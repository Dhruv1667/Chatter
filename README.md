<p align="center">
  <img src="assets/chatter.ico" width="96" alt="Chatter Icon">
</p>

<h1 align="center">Chatter</h1>

<p align="center">
   <strong>Stream Chat Aggregator</strong><br>
  A sleek, desktop-style chat application for Twitch and YouTube live streams.<br>
  Unified feed, split view, read markers, emote support, zen mode, and more.
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a> &bull;
  <a href="#requirements">Requirements</a> &bull;
  <a href="#features">Features</a> &bull;
  <a href="#app-guide">App Guide</a> &bull;
  <a href="#chat-mute">Chat Mute</a> &bull;
  <a href="#keyboard-shortcuts">Shortcuts</a> &bull;
  <a href="#architecture">Architecture</a> &bull;
  <a href="#license">License</a>
</p>

---

## Quick Start

### Option A: Build & Run (Recommended)

```bash
dotnet build src\Chatter.csproj
.\src\bin\Debug\net8.0-windows\Chatter.exe
```

No Chrome, Edge, or browser needed. WebView2 Runtime auto-downloads on first run.

### Option B: Serve in Any Browser

```bash
npx serve .
```

Then open `http://localhost:3000` (browser needed, some features may be limited without the launcher's CORS proxy).

---

## Requirements

### To Run the App

| Requirement | Details |
|-------------|---------|
| **Windows 10/11** | The launcher is built for Windows |
| **.NET 8 Runtime** | Included with the SDK; standalone runtime works too |
| **WebView2 Runtime** | Auto-downloads on first run if missing (Win11 has it built-in) |
| **Internet connection** | Required for Twitch IRC, YouTube API, and emote fetching |

### To Build from Source

| Requirement | Details |
|-------------|---------|
| **.NET 8 SDK** | For `dotnet build` — download from [dotnet.microsoft.com](https://dotnet.microsoft.com/en-us/download/dotnet/8.0) |

### Optional (for Full Features)

| Requirement | Details |
|-------------|---------|
| **Twitch OAuth** | Client ID + Access Token for profile pictures and higher rate limits |
| **YouTube API Key(s)** | **Required** for YouTube chat polling. Up to 5 keys (from separate Google Cloud projects) multiply your daily quota; blank rows are ignored |

---

## Features

### Chat Aggregation

- **Twitch** — Connect via IRC WebSocket (anonymous or OAuth)
- **YouTube** — Connect via Live Chat API polling (**a YouTube Data API key is required** to read chat). Only messages sent **after** you join are shown — the live buffer predating your connection and any historical backfill are skipped, and supports up to 5 API keys (from separate Google Cloud projects) that multiply your daily quota and rotate automatically when one is exhausted
- **Unified Feed** — All messages from all platforms in a single scrollable list
- **Split View** — Separate columns per platform side-by-side

### Emote Support

- **Twitch Native Emotes** — Parsed from IRC tags, rendered inline
- **BetterTTV (BTTV)** — Channel + global emotes
- **FrankerFaceZ (FFZ)** — Channel emotes
- **7TV** — Channel emotes
- Emotes are fetched on first message from a channel and cached
- Configurable emote size (0.8em – 3.0em) in the Customization panel

### Profile Pictures

- **YouTube** — Profile images fetched from the YouTube API
- **Twitch** — User IDs parsed from IRC tags; profile images fetched via the Helix API (requires OAuth)
- Falls back to generated DiceBear avatars when API credentials aren't available

### YouTube Membership Badges

- **Real member badges** (the custom gem image each member earns) are rendered next to member
  messages, just like on YouTube.
- How it works: YouTube only generates the live-chat continuation client-side, so the launcher
  (`Chatter.exe`) opens a **hidden WebView2** that loads the live chat, captures the initial token,
  then polls YouTube's InnerTube `get_live_chat` endpoint (server-side, using the browser's cookies,
  no CORS) to collect each member's badge image. The connector reads this map from the launcher and
  attaches the correct badge per author.
- This requires the **launcher** (`Chatter.exe`). In browser-only mode (`npx serve`) the badge map
  endpoint is unavailable, so members fall back to a generic "YouTube Member" label with no image.
- Works for logged-out chat; if a channel serves member badges only to signed-in viewers, sign the
  hidden WebView2 session into that Google account.

### Read Markers

- **Tick Styles** — Choose between Checkmark or Heart icon in settings
- **Persistent Glow** — Ticked messages glow permanently so you can see where you left off
- **Scroll-to-Read** — Jump to your latest read position with one click
- **Clear All** — Reset all markers from the sidebar

### Zen Mode

- Toggle via the titlebar button
- Hides the sidebar and chat headers for a distraction-free experience
- Auto-resizes the browser window; restores previous size on exit

### User Profile & Message History

- Click any username to open a profile popup with their avatar and stats (message count, platform, first seen)
- Below the stats is that user's full message history for the current session
- Quick-mute the user directly from the popup

### Search & Highlights

- Click the search icon in the toolbar to filter messages
- Matching messages get a bright, pulsing highlight in real-time as you type
- Set custom **keywords** to auto-highlight important messages
- `@mentions` glow inline so replies stand out
- Press `Escape` or clear the input to remove search highlights

### Chat Mute System

- **Mute Levels** — Three types of mute rules:
  - **Mute User** — Block all messages from a specific user
  - **Mute Keyword** — Block any message containing specific text
  - **Mute User+Keyword** — Block specific text from a specific user only
- **Mute vs Hide** — Choose what happens to blocked messages:
  - **Mute** — For critical messages. Hidden from chat but saved in the Muted Log for later review
  - **Hide** — For noncritical, annoying messages. Completely removed from chat with no trace
- **Muted Messages Log** — Dedicated tab showing all muted messages with metadata (who, when, which rule)
- **Mute Indicator** — Toggle-able indicator in chat showing "[message hidden]" when messages are blocked
- **Two Access Points** — Manage mutes from:
  - **Toolbar** — Filter icon opens full mute management panel
  - **User Modal** — Click username → "Mute" button for quick action

### Customization

Settings are grouped into six collapsible sidebar sections:

- **Theme** — Pick an accent color, and choose a background from 9 presets (Default, Midnight, Ocean, Forest, Rose, Sunset, Nord, Dracula, Light) or a custom color
- **Text & Fonts** — Font family (Default, System, Rounded, Monospace, Serif), font size (10px – 24px), and line spacing
- **Timestamps** — Toggle visibility, 12h/24h format, and show/hide seconds
- **Messages & Layout** — Chat density, row style (None / Zebra striping / Platform tint), animation speed, and max messages kept in the feed
- **Emotes & Badges** — Emote size (0.8em – 3.0em), badge size, and toggles for platform badges, user badges, and avatars
- **Highlights** — Highlight messages containing custom keywords, and make `@mentions` glow inline

### Settings Persistence

- All settings auto-save (localStorage + `config.json` when running via the launcher)
- Visual save indicator in the titlebar
- Export/Import as JSON for backup or sharing

---

## App Guide

### 1. Connecting to Twitch

1. Open the sidebar and expand the **Connections** section
2. Enter a Twitch channel name (e.g. `shroud`)
3. Click **Connect**
4. Messages will start appearing in the chat feed

**With OAuth (recommended for full features):**

1. Expand the **Twitch OAuth** section in the sidebar
2. Enter your **Client ID** and **Access Token**
3. Click **Test Connection** to verify
4. This enables profile pictures and higher rate limits

### 2. Connecting to YouTube

1. Expand the **YouTube** section in the sidebar
2. Enter a **Channel ID** (the string after `/channel/` in the URL)
3. Enter up to **5 YouTube Data API v3 Keys** in the five API Key fields (required for chat). Blank rows are ignored, and Chatter automatically rotates to the next key when one hits its daily quota
4. To **send** chat messages, you must link an account:
   - In **Google Cloud Console**, create an OAuth client of type **"Web application"** (a *Desktop app* client rejects custom `http://localhost/...` redirect URIs and fails with "request is invalid")
   - Enable the **YouTube Data API v3** on the project
   - Add this exact URI as an **Authorized Redirect URI**: **`http://localhost:8890`** (works for both the launcher and `npx serve -l 8890` — the redirect lands on the app origin; the OAuth popup captures the result and closes itself instead of reopening the full app)
   - On the **OAuth consent screen**, add your own Google account as a **Test User** (the `youtube.force-ssl` scope is restricted)
   - Paste the **Client ID** into the **OAuth Client ID** field
   - Click **Link YouTube Account** — Chatter opens Google's consent screen in your browser; authorize and return
   - Works in both the launcher (`Chatter.exe`) and browser/npx mode, as long as the redirect URI you registered matches the origin you run Chatter on.
5. Click **Connect**

### 3. Layout Modes

| Mode | Description |
|------|-------------|
| **Unified** | All messages in one feed, sorted by time |
| **Split** | Side-by-side columns — one for Twitch, one for YouTube |

Toggle between modes using the buttons in the sidebar **Layout** section.

### 4. Using Read Markers

1. Scroll through messages — click the **tick icon** on any message to mark it as read
2. All ticked messages will glow, making it easy to see your read position
3. Use the **scroll-to-read arrow** in the toolbar to jump back to your latest marker
4. To clear all markers, click **Clear All** in the sidebar
5. Switch between **Checkmark** and **Heart** tick style in the Read Markers settings

### 5. Focus Mode (Zen)

Click the layout icon in the titlebar to enter focus mode. The sidebar and chat headers disappear, leaving only the chat feed. The browser window also resizes for a cleaner look. Click again to restore.

### 6. Searching Messages

Click the **search icon** in the toolbar. Type a keyword — matching messages are highlighted instantly. Press `Escape` to clear.

### 7. Viewing a User's History

Click any **username** in the chat. A modal opens showing all messages from that user in the current session.

### 8. Customizing the Look

Expand any of the six customization sections in the sidebar:

- **Theme** — accent color and background (preset or custom)
- **Text & Fonts** — font family, font size (10px – 24px), line spacing
- **Timestamps** — visibility, 12h/24h format, seconds
- **Messages & Layout** — chat density, row style, animation speed, max messages
- **Emotes & Badges** — emote size, badge size, and platform/user-badge/avatar toggles
- **Highlights** — keyword highlighting and `@mention` glow

### 9. Emotes

Emotes are automatically fetched when a message arrives from a new channel. No manual setup is needed. The app supports:

- Twitch native emotes (from the IRC `emotes` tag)
- BetterTTV, FrankerFaceZ, and 7TV emotes (fetched via REST APIs)
- Emote size is configurable in the Customization panel

### 10. Backup & Restore

- Press `Ctrl+E` to export your settings as a JSON file
- Press `Ctrl+I` to import settings from a JSON file

### 11. Using Chat Mute

The chat mute system lets you block annoying or critical messages from appearing in your chat.

**Adding a Mute Rule:**

1. Click the **filter icon** in the toolbar to open the Mute Panel
2. Enter a **Username** (optional) — blocks all messages from that user
3. Enter a **Keyword** (optional) — blocks any message containing that text
4. You can enter both for precise targeting (e.g., only block Nightbot's song requests)
5. Select an action:
   - **Hide** — For noncritical messages. Completely removed, no trace left
   - **Mute** — For critical messages. Hidden but saved in the Muted Log for review
6. Click **+ Add** to create the rule

**Quick Mute from Chat:**

1. Click any **username** in the chat
2. In the user modal, click the **Mute** button
3. This mutes all messages from that user
4. Optionally enter a keyword to mute specific text from that user

**Viewing Muted Messages:**

1. Click the **eye-off icon** in the toolbar to open the Muted Messages tab
2. See all muted messages with timestamps, usernames, and which rule matched
3. Click **Clear** to empty the log

**Configuring Mute Indicator:**

1. Open the Mute Panel (filter icon in toolbar)
2. Toggle **"Show mute indicator in chat"** at the bottom
   - **ON** — Shows "[message hidden]" indicator when messages are blocked
   - **OFF** — Messages vanish completely with no trace

**Understanding Mute vs Hide:**

| Action | Use Case | Behavior |
|--------|----------|----------|
| **Mute** | Critical messages you want to review later | Hidden from chat, saved to Muted Log |
| **Hide** | Noncritical annoying messages | Completely removed, no trace (when indicator off) |

---

## Chat Mute

### Overview

The Chat Mute system lets you filter messages by username, keyword, or both. It's designed to help you manage spam, block annoying bots, or focus on specific conversations.

### Mute Types

| Type | What It Matches | Example |
|------|-----------------|---------|
| **User** | All messages from that person | `nightbot` → every Nightbot message |
| **Keyword** | Any message containing that text | `!songrequest` → anyone saying it |
| **User+Keyword** | Specific text from specific user | `nightbot` + `!songrequest` → only Nightbot's song requests |

### Mute vs Hide

| Action | Use Case | Behavior |
|--------|----------|----------|
| **Mute** | Critical messages you want to review later | Hidden from chat, saved to Muted Log |
| **Hide** | Noncritical annoying messages | Completely removed, no trace (when indicator off) |

### Quick Reference

| Action | How To |
|--------|--------|
| Open Mute Panel | Click filter icon in toolbar |
| Add mute rule | Enter username/keyword, select action, click + Add |
| Quick mute user | Click username → "Mute" button |
| View muted log | Click eye-off icon in toolbar |
| Toggle indicator | Mute Panel → "Show mute indicator in chat" |

---

## Keyboard Shortcuts

| Shortcut | Action |
|----------|--------|
| `Ctrl+S` | Force save settings |
| `Ctrl+E` | Export settings as JSON |
| `Ctrl+I` | Import settings from JSON |
| `Escape` | Close modals, clear search |

### 12. Protected Credential Fields

Sensitive fields — Twitch **Client ID** and **Access Token**, YouTube **OAuth Client ID**,
**Client Secret**, and all **API Keys** — are masked by default (rendered as dots). Each has an
eye toggle button next to it to reveal/hide the value, so credentials aren't exposed on screen.

---

## Architecture

```
Chatter/
├── src/
│   ├── Chatter.csproj       # .NET 8 project file
│   └── launcher.cs          # C# launcher (WebView2 standalone)
├── index.html               # Single-page app shell
├── js/
│   ├── app.js               # Main controller — state, DOM, events, rendering
│   ├── storage.js           # config persistence with deep merge & export/import
│   ├── twitch-connector.js  # Twitch IRC WebSocket client
│   ├── youtube-connector.js # YouTube Live Chat API poller
│   ├── badge-manager.js     # Twitch/YouTube badge fetching, caching & resolution
│   └── emote-manager.js     # BTTV, FFZ, 7TV, Twitch emote fetching & rendering
├── css/
│   └── styles.css           # All CSS (sidebar, titlebar, themes, responsive)
├── assets/                  # App icon + platform/badge SVGs
├── pages/
│   └── twitch-callback.html # Twitch OAuth callback handler
├── .gitignore
└── README.md
```

### Module Responsibilities

| Module | Purpose |
|--------|---------|
| `js/app.js` | Main controller — initializes connectors, manages DOM, handles events, renders messages |
| `js/storage.js` | `StorageManager` class — auto-save, deep merge, export/import |
| `js/twitch-connector.js` | Twitch IRC WebSocket — connects, joins channels, parses messages, fetches profile images |
| `js/youtube-connector.js` | YouTube Live Chat API — polls for new messages via long-polling |
| `js/badge-manager.js` | Fetches and caches Twitch (channel + global) and YouTube badges; resolves the correct badge per user/tier |
| `js/emote-manager.js` | Fetches and caches emotes from BTTV, FFZ, 7TV, and Twitch; renders emote `<img>` tags |
| `launcher.cs` | Windows launcher — hosts WebView2 control, starts embedded HTTP server, provides CORS proxy, and runs a hidden WebView2 that captures YouTube live-chat tokens for real membership badges |

---

## Development

### Tech Stack

- **HTML5 / CSS3 / Vanilla JavaScript** — no frameworks, no build step
- **Lucide Icons** — the only external dependency (loaded via CDN)
- **Google Fonts** — Outfit + Plus Jakarta Sans

### Running Locally (Browser)

1. Clone or download the project
2. Start a local server:

```bash
npx serve .
```

3. Open `http://localhost:3000` in your browser

> Note: The embedded CORS proxy (`/api/proxy`) is only available when using the launcher. Browser-only mode may have limitations for some API calls.

### Building the Standalone Launcher

```bash
dotnet build src\Chatter.csproj
.\src\bin\Debug\net8.0-windows\Chatter.exe
```

The launcher is a .NET 8 Windows Forms app that:
- Starts an embedded HTTP server to serve the app
- Hosts a WebView2 control in a borderless window
- Provides maximize/minimize/close buttons and titlebar dragging
- Includes a CORS proxy endpoint for Twitch/YouTube APIs
- Runs a hidden WebView2 to capture YouTube live-chat tokens and poll for real membership badges
  (`/api/yt-capture`, `/api/yt-member-badges`)
- Auto-downloads the WebView2 Runtime if not present

Requires .NET 8 SDK. Output is a single `.exe` in `bin\Debug\net8.0-windows\`.

---

## Common Issues

| Issue | Cause | Fix |
|-------|-------|-----|
| Icons not loading | Lucide script loaded before DOM | Ensure `<script src="lucide">` is at the bottom of `<body>`, after `app.js` |
| Settings not persisting | Using `file://` protocol | Run via `Chatter.exe` or a local HTTP server |
| Zen mode window not resizing | Browser may block resize | Allow popups/resize for localhost |
| Emotes not showing | Channel not yet fetched | Send a message in the channel; emotes load on first activity |
| Profile pictures missing | No Twitch OAuth configured | Enter Client ID + Access Token in the Twitch OAuth section |
| WebView2 Runtime missing | First run on Win10 | Auto-downloaded on first launch; ensure internet connection |
| Build fails (MSB3277) | WindowsBase version conflict | Safe warning — reference resolution non-critical |

---

## License

This project is owned by [github.com/Dhruv1667](https://github.com/Dhruv1667/). All rights reserved. Do not redistribute, rehost, or republish without explicit permission from the owner.

---

<p align="center">
  Built with care for the streaming community.
</p>
