# reader-gas

This Google Apps Script web app is the backend for the RSS reader at `/reader`. The web app uses the `doPost` JSON API to read feeds and articles and to manage feeds. Read status is kept on the device and synced to the `read_states` sheet (`sync_read_states`, owner only).

Sign-in works like tweet-gas. The server verifies the Google ID token locally (RS256 against Google's published signing keys, cached in the `GOOGLE_JWKS_JSON` script property with an embedded snapshot as fallback; UrlFetch is spent only when a token arrives with an unknown `kid`, to refresh the keys once) and creates an owner session only for the owner. Sign-in therefore keeps working while the account-wide UrlFetch quota is exhausted.

## How feeds update

The `fetchFeeds` trigger runs every hour. It gets new YouTube items through the Data API and adds them to the `articles` sheet. In v2, the browser gets ordinary RSS feeds itself.

- The row order in `feeds` is the display order. New feeds go at the end. During each hourly run, `fetchFeeds` puts feeds in category groups. It keeps the order in which the categories first appear and keeps the existing order within each category. If the order changes, it writes all rows back together, keeps every column value, and does not add or delete rows.
- Before fetching items, `syncYouTubeSubscriptions` adds or removes channel feeds to match the owner's YouTube subscriptions. It reads subscriptions as the owner through the YouTube Advanced Service. This needs the `youtube.readonly` scope and is separate from the API key used to get videos.
- Subscription sync checks only standard channel URLs (`/channel/UC...`). It leaves ordinary feeds and playlists alone. The owner's channel (`UCbiDZXbr391oT_vsRiqwPFg`, called `YT_AUDIO_ALWAYS_CHANNEL_ID` in the code) is pinned because it does not appear in the owner's subscriptions.
- A new channel gets the category `YouTube` and the title from YouTube. You can change the category later on the feed management screen. Sync does not rename an existing feed, so it keeps manual title edits.
- If the subscription request fails or returns no subscriptions, sync changes nothing. If more than five feeds would be removed in one run, sync skips those removals and logs a warning. Logger records the result, including counts and reasons for additions, removals, and skipped changes.

### YouTube playlist feeds

You can add a public or unlisted YouTube playlist using `/playlist?list=...`. A supported ID is at least 10 characters long and uses only letters, numbers, hyphens, or underscores. The browser uses the same rules. The app rejects short special IDs such as `WL` (Watch Later) and `LL` (Liked videos), since the official API cannot fetch them. It also rejects auto-made radio and mix playlists whose IDs start with `LR` or `RD`, since playlistItems returns no items for them.

Each hour, `playlistItems` uses the API key to get up to two pages (100 items). The app uses the order in which videos were added to the playlist and stores the time each was added in `published_at`. It gets the title with `playlists.list`.

The playlist is the source of truth. The app removes articles that are not in the fetched list only if every page loaded and at least one item came back. It does not remove anything if the fetch fails or returns no items. If more than 20 items would be removed in one run, it skips those removals and logs a warning. Subscription sync does not touch playlists.

## YouTube audio

### How audio requests work

Audio extraction runs as a separate job, like ogp. Both Apps Script and the browser (reader) send requests to the home server's public `yt-audio` command. Duplicate requests are absorbed by the home server.

The hourly Apps Script job requests each starred video whose audio URL is missing or old, up to 200 videos per run. Manual stars come first. `set_star` also sends a request at once when a star is added. This keeps audio ready overnight, so videos can play as soon as the app opens in the morning.

The browser still sends requests on a background refresh or when you add a star. This is a fallback if Apps Script cannot send requests, for example when it reaches its daily UrlFetch limit. The `list` response sends the command URL and token only to owner sessions. The browser keeps them only in memory. They are no longer passed at build time, so the public bundle does not contain them. The Apps Script backend decides which items count as starred and returns audio URLs that are ready.

### Which videos get audio

By default, the newest three eligible videos in each feed get audio. Videos known to be shorter than 90 seconds do not take a slot, so the next video can take their place. This keeps Shorts and other short clips out. Videos with an unknown length still count.

The app gets length with `videos.list` (`part=contentDetails`) and saves it in the `duration_sec` column of `articles`. It does this only for new rows and older rows with no length, in channels as well as playlists; when every candidate already has a saved length, it does not call `videos.list` at all. It asks once for the remaining candidates in each channel and once per page (up to 50 items) in each playlist. Music channels use the same three-video rule as other channels. The old rule for the `音楽` category (the 20 newest, with no age limit) is gone. Use a playlist feed if you want to play more older videos.

Two kinds of feed skip both the three-video limit and the 90-second cutoff:

- The owner's channel, `藤原史和 川口を歩くQAエンジニア` (`UCbiDZXbr391oT_vsRiqwPFg`, called `YT_AUDIO_ALWAYS_CHANNEL_ID` in the code). All available items (up to 20) go back on the queue every hour. The home server refreshes URLs that are more than four hours old, so these URLs are renewed before they expire without changing the home server.
- Playlist feeds. Every fetched item counts because the owner chose those videos by hand.

The app plans up to 200 requests across normal and all-item feeds. The old limit of 100 kept leaving out feeds near the end of the list. If the plan has more than 200 requests, it uses feed order to cut the list at 200. Manual stars go first so they keep their places.

### Stars and manual choices

The app requests audio and includes it in RSS only for videos that count as starred. The `star_override` column in `articles` stores only manual choices: `on` means you added a star, `off` means you removed it, and blank means the normal rule applies. The normal ranking always looks at the whole set of articles, including manual choices. Removing a star does not give that slot to the next video.

Only the owner can call `set_star`. Adding a star also asks for audio right away. The request plan puts manually starred items first, in feed order and then newest first. The `list` response includes each article's `star_state` (manual setting) and `starred` (whether it counts as starred). If an old sheet has no `star_override` column, every row uses the normal rule and you do not need to migrate the sheet.

### How RSS links to the audio

The home server publishes the results at `<A_ZE_GS_BASE_URL>/audio-urls.json`. It maps each video ID to `{url, ts, dur}`. The optional `dur` field is the real length in seconds.

- RSS (`?rss=`) adds an audio attachment (enclosure) only if the matching URL is at most five hours old. If the entry includes `dur`, RSS adds `<itunes:duration>` rounded to whole seconds. No audio file is stored.
- If `YT_PLAY_TOKEN` is set, the enclosure uses the home server's relay URL (`<Y_ZE_GS_BASE_URL>/<token>/<動画ID>`). Otherwise it uses the direct URL. A normal GET to the direct URL can be limited to about 31 KB/s, so a long video can take about 40 seconds to start. The relay reads the audio in Range requests and streams it without saving a file.
- The audio uses fragmented MP4 (fMP4), which can contain the length twice. Some players, especially on iOS, may show double the real length. The browser uses `itunes:duration` as the real length for display and seeking.

## Listening and reading stats

The browser sends events in batches to `log_events` (owner only). The app adds them to the `events` sheet.

| Event | What it means |
| --- | --- |
| `feed_view` | Opened a feed. |
| `article_open` | Opened an article. |
| `play` | Played audio. It includes how many seconds the user listened to before stopping. |
| `scroll` | Scrolled the feed. This is a weaker signal than a click. The browser sends it at most once per visit. |
| `expand` | Opened an article's full summary with **もっと見る** (Show more). This is a sign of stronger interest in the article. |

The hourly `fetchFeeds` trigger totals up the events once a week and removes raw events older than 90 days. It checks `WEEKLY_ROLLUP_LAST_RUN_AT` rather than using a new trigger. Totals go to `weekly_stats`, with weeks starting Monday in Asia/Tokyo. The totals do not expire. `stats` returns the last 26 weeks and the uncounted events for the current week.

## Sheets

Set the spreadsheet ID with the `SPREADSHEET_ID` script property. Do not put the ID directly in the code.

| Tab | What it stores |
| --- | --- |
| `feeds` | The main feed list. Manage it from the web app with listFeeds / saveFeed / deleteFeed / reorderFeeds. The `sort_order` column controls article order: `asc` means oldest first; otherwise, the default is newest first. For an old sheet without this field, the app adds the header on save or during a feed update. |
| `articles` | The articles. The `id` is a SHA-256 hash of the feed ID and the article GUID or link. `star_override` stores manual star choices only (blank means automatic). `duration_sec` is the video length in seconds, used to skip videos under 90 seconds. Blank means the length is unknown and the video still counts. The app adds the header to old sheets during a feed update. |
| `owner_sessions` | The app creates this tab and saves token hashes only. More than one device can have a session at the same time. `role` is `owner` or `readonly`. |
| `events` | Raw listening and reading events. The app creates this tab. Its columns are `ts, type, feed_id, feed_title, article_id, article_title, seconds`. Only `play` uses `seconds`. Events are kept for 90 days. |
| `weekly_stats` | Weekly totals, kept without a time limit. The app creates this tab. Its columns are `week` (the Monday date in Asia/Tokyo), `feed_id, feed_title, views, opens, plays, seconds, scrolls, expands`. The app adds missing `scrolls` and `expands` headers when it writes weekly totals and treats old values as zero. |

The app removes articles 60 days after it first gets them, or once they fall outside the newest 5,000. It removes raw events older than 90 days after adding them to the weekly totals.

## API (doPost, JSON)

| Action | Arguments | What it does |
| --- | --- | --- |
| `exchange_session` | `idToken` | Checks the Google ID token and gives the owner a session for 30 days. |
| `exchange_share` | `shareToken` | Checks a temporary access link and gives a read-only session. |
| `list` | `sessionToken`, `limit?` (up to 500) | Returns articles newest first. `isRead` is always `false` because read status stays on the device. Each article has `star_state` and `starred`. The response also includes feeds with unread counts, which are the server's article counts. In v2, the main use is to get the feed list with fetchUrl. |
| `listFeeds` | `sessionToken` (owner) | Returns all feeds for the management screen, with the last fetch and unread counts. Read-only sessions cannot use it. |
| `saveFeed` | `sessionToken` (owner), `feed:{id,title,url,category,sortDirection?}` | Adds or updates a feed. Invalid input returns `{ok:false, error:"invalid", message}`. If the URL changes, the app clears etag/last_modified. If you leave out `sortDirection` (`asc` / `desc`) when updating, it keeps the old order. For a YouTube channel, pass `/channel/UC...` or `/@handle`. The Data API looks up handles and fills in the title, and the app saves the `/channel/UC...` form. It also accepts `/playlist?list=...` and removes extra query parameters before saving. |
| `deleteFeed` | `sessionToken` (owner), `feedId` | Deletes the feed row and its articles. An unknown ID returns `{ok:false, error:"not_found"}`. |
| `reorderFeeds` | `sessionToken` (owner), `feedIds:[...]` | Changes display order by rewriting the rows in the feeds sheet. Send every current feed ID once. Missing, extra, or repeated IDs return `{ok:false, error:"invalid", message}`. |
| `set_star` | `sessionToken` (owner), `id`, `on` | Saves a manual star choice. `on:true` adds a star and asks for audio at once; `on:false` removes the star. An unknown ID returns `{ok:false, error:"not_found"}`. |
| `log_events` | `sessionToken` (owner), `events:[{type, feed_id, feed_title?, article_id?, article_title?, seconds?, ts?}]` | Appends events to the `events` sheet and returns `{ok:true, saved}`, where saved is the number of stored events. Send at most 50 per request. Invalid rows are skipped. The allowed types are `feed_view` / `article_open` / `play` / `scroll` / `expand`. IDs are cut to 128 characters and titles to 200. For `play`, `seconds` must be a number of at least zero. The app uses a valid `ts` or falls back to the time it got the request. |
| `stats` | `sessionToken` (owner) | Returns `{ok:true, weekly, currentWeek, current}`. `weekly` is the last 26 weeks from `weekly_stats`. The app totals this week's `current` values from `events` when you ask. Both group `views` / `opens` / `plays` / `seconds` / `scrolls` / `expands` by week and feed. |
| `issueShareLink` | `sessionToken` (owner) | Creates a temporary link and returns `{ok:true, token, expiresAt}`. The link lasts 30 days and replaces any old link. The server saves only the hash and returns the plain token only in this response. |
| `getShareLinkStatus` | `sessionToken` (owner) | Returns `{ok:true, active, expiresAt}`. If the link is missing or expired, it returns `active:false` and `expiresAt:null`. |
| `revokeShareLink` | `sessionToken` (owner) | Deletes the saved share link right away and returns `{ok:true}`. |
| `statusboard_summary` | `token` | Read-only summary for the StatusBoard widget. Checks the dedicated `STATUSBOARD_TOKEN` script property (owner sessions and share links do not work here) and returns `{ok:true, unread, snsUnread, snsUnreadBySns, asOf}`. `unread` counts `articles` rows that are not marked read in `read_states`. `snsUnread` is the unread count of the SNS notification feeds in the reader's 個人 tab (X freddie通知, X anemone通知, Instagramコメント, Instagram DM, Threads返信). Those feeds are fetched by the browser and never reach `articles`, so the server fetches them on each call, builds article IDs the same way the browser does (URL hash of the feed, then `guid` or `link`), and checks them against `read_states`. Items older than 60 days follow the feed's `past_guard`, as in the browser. Feeds are picked by title, ignoring spaces and letter case (so `X freddie 通知` matches `X freddie通知`); the `STATUSBOARD_SNS_FEEDS` script property (titles, feed IDs or URLs, one per line or comma-separated) replaces the default list. `snsUnreadBySns` splits the same count into `{x, instagram, threads}` by feed title (the two X feeds sum into `x`, Instagram comments and DM into `instagram`); a service whose feeds could not be fetched at all is `null` there, and a feed that matches none of the three counts toward `snsUnread` only. `snsUnread` and `snsUnreadBySns` are `null` when no feed matches or none could be fetched, and a feed that fails to load is left out of the count. `asOf` is the check time in ISO 8601 (`+09:00`). Any failure, including an unset token, returns only `{ok:false}`. It reads the sheets only and creates nothing. |

The old private flag (`isPrivate`, or the `is_private` column in feeds) was not used by the frontend, and the server ignored input values. The app no longer calculates, saves, or returns it. The feeds sheet had nine columns after this change: id, title, url, category, etag, last_modified, last_fetched_at, last_status, last_error. The app now adds `sort_order` at the end when needed, so there are ten columns. Only `asc` feeds show oldest first. The API returns this setting as `sortDirection` (`asc` / `desc`).

### GET requests

`doGet` returns `{ok:true, service:"reader-gas"}` for a health check. It also serves YouTube feeds as RSS 2.0 (`?rss=<フィードID>`), with only unread items: articles marked read in `read_states` are left out, and articles with no `read_states` row count as unread. A feed ID that is not supported returns `{ok:false, error:"feed_not_found"}`. The `urlfetch_stats` action also works over GET (`?action=urlfetch_stats&token=...`), returning the UrlFetch consumption counts for the dedicated stats token only. The `statusboard_summary` action also works over GET (`?action=statusboard_summary&token=...`), returning the same summary as the POST form, because the StatusBoard aggregator calls every source with GET. Any failure there returns only `{ok:false}`.

The app keeps the finished `?rss=` response in CacheService for 20 minutes per feed. On a cache hit, it does not read the sheet. The app clears the affected feed's cache as soon as you add or remove a star (`set_star`), save a feed, or delete one. A read-state sync (`sync_read_states`) clears every feed's RSS cache, because the unread-only contents change.

The app also caches `audio-urls.json` for 10 minutes so different feeds can share one download. The file can exceed 100 KB, so it splits the text to stay under the 100 KB limit per cache value. If the cache is missing or broken, the app gets or builds the data again, with the same response.

Failed sign-in returns `{ok:false, error:"unauthorized"}`. A read-only session trying to write gets `{ok:false, error:"forbidden"}`.

## Setup

### Script properties

| Name | When needed | What it is for |
| --- | --- | --- |
| `SPREADSHEET_ID` | Required | The ID of the production `reader` spreadsheet, or `reader-staging` in staging. |
| `YOUTUBE_API_KEY` | YouTube | The YouTube Data API v3 key. Required to fetch YouTube items. |
| `A_ZE_GS_TOKEN` | Audio | The token for `yt-audio` requests. The server uses it for its own requests. Its `list` response also shares this token with `A_ZE_GS_BASE_URL` only for owner sessions. The browser keeps them in memory. Read-only sessions do not get them. |
| `YT_PLAY_TOKEN` | Audio | The token for the home server's `yt-play` relay. If set, the `?rss=` enclosure uses the relay URL (`<Y_ZE_GS_BASE_URL>/<token>/<動画ID>`). If missing or empty, RSS keeps the direct URL. |
| `A_ZE_GS_BASE_URL` | Audio | The base URL of the home server's public audio host, with no trailing slash. The app gets `audio-urls.json` here, sends its own `yt-audio` requests here, and sends this address to owner sessions in `list` for browser audio requests. The app reads this property instead of storing the host in code. If missing, it skips the download and serves RSS without enclosures. |
| `Y_ZE_GS_BASE_URL` | Audio | The base URL of the public relay host, with no trailing slash. The app uses it to build relay URLs. If missing, it keeps the direct URL. |
| `GOOGLE_CLIENT_ID` | Sign-in | The OAuth client ID whose `aud` ID tokens must carry, like tweet-gas. Sign-in fails closed while it is unset. |
| `ALLOWED_EMAIL` | Sign-in | Comma-separated email addresses allowed to sign in. Sign-in fails closed while it is unset. |
| `GOOGLE_JWKS_JSON` | Managed | Cached Google signing keys for local ID-token verification. The app writes it when the keys rotate; do not set it by hand. |
| `SHARE_TOKEN_HASH` / `SHARE_EXPIRES_AT` | Set when a link is created | The SHA-256 hash and expiry time of the temporary access link. `exchange_share` reads them, `issueShareLink` writes them, and `revokeShareLink` deletes them. Do not set them by hand. |
| `WEEKLY_ROLLUP_LAST_RUN_AT` | Set by the app | The last weekly stats run time, in milliseconds. The weekly check in `fetchFeeds` reads and writes it. Do not set it by hand. |
| `STATUSBOARD_TOKEN` | StatusBoard | The dedicated token for `statusboard_summary`. Set the same value in the StatusBoard side. If missing or empty, the action always returns `{ok:false}`. |
| `URLFETCH_STATS_TOKEN` | UrlFetch meter | The dedicated token for `action=urlfetch_stats` (UrlFetch consumption counts) only, sent as `token` on GET or POST. It unlocks nothing else; while unset or empty, the token entry always returns `{ok:false, error:"unauthorized"}` and the counts stay owner-only. |

If the settings page does not save a property, run `PropertiesService.getScriptProperties().setProperty(...)` once from a temporary file. Open the settings page in a new tab and check that the property is still there.

### Run these functions once

1. Run `setupFetchTrigger` to set up or reset the hourly `fetchFeeds` trigger.
2. Run `syncYouTubeSubscriptions` once from the editor and grant the `youtube.readonly` scope for the YouTube Advanced Service. If it gets a permission error because Google kept an older set of scopes, remove this project's access in the Google Account page **サードパーティ製のアプリとサービス** (Third-party apps and services). Then run the function and grant access again.
3. Run `fetchFeeds` once to check it. Look at `last_status` in `feeds` and check that new items were added to `articles`.
4. After deploying, open `/exec` with GET as an anonymous user and check for `{ok:true, service:"reader-gas"}`. In `appsscript.json`, `webapp.access` is `ANYONE_ANONYMOUS`.

### Temporary access links

The owner makes a link with `issueShareLink`. It lasts 30 days. The frontend gets `#share=<トークン>` and calls `exchange_share` to get a read-only session. The server keeps one record in `SHARE_TOKEN_HASH` / `SHARE_EXPIRES_AT`. It stores only the token's SHA-256 hash, not the plain token.

A new link replaces the record and turns off the old link. Use `revokeShareLink` to turn it off at once or `getShareLinkStatus` to check it. The check still goes from `exchange_share` to `validateShareToken`. The stored properties are also unchanged, so there is no migration and existing links still work.

## Development

```sh
npm test   # node build.js && node --test test/main.test.js test/abnormal.test.js test/property.test.js
npm run build
npm run smoke   # Check the production /exec (see below)
```

- Keep the final `export { ... };` in `src/main.js` on one line. `build.js` removes it with a regular expression before writing `dist/Code.gs`.
- The server does not parse feed XML. The browser parses RSS and Atom. YouTube uses JSON from the Data API.

### Check a deployment

`npm run smoke` (`scripts/smoke.mjs`) calls the production `/exec` as an anonymous user. It checks these results:

- The health check is `{ok:true, service:"reader-gas"}`.
- A YouTube feed has both an item and a GUID: `?rss=85ce0e8df21fc1c6` (the rakutentech feed's hash ID).
- An existing non-YouTube feed and an unknown ID both give `feed_not_found`.
- `list` without a session gives `unauthorized`.

The check exits with code 1 if any check fails. Set `READER_GAS_EXEC_URL` to test another URL. If unset, it uses production.

## CI

GitHub secrets: `CLASPRC_JSON`, `SCRIPT_ID`, `DEPLOYMENT_ID`, `STAGING_SCRIPT_ID`, `STAGING_DEPLOYMENT_ID`.

The workflow is `.github/workflows/node.yaml`, like the other Apps Script repositories. If you need to change it, edit it in a browser because GitHub MCP cannot push that change. Pushes to a branch other than main deploy to staging. Merges to main deploy to production.
