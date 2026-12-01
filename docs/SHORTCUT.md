# iPhone Shortcut: send an Apple Music playlist to Jam

The Shortcut reads a playlist from the Music app on your iPhone and POSTs the songs to
`https://<your-jam-url>/api/playlists/import`. The playlist then appears in Jam under
**My playlists**. Running it again with the same playlist name **refreshes** that playlist.

Nothing here needs the paid Apple Developer Program. Everything runs locally on your phone.

> **Heads-up:** Apple renames Shortcuts actions from time to time. If an action below
> isn't found by that exact name, search the action list for **"playlist"** or **"music"**.
> The Jam server is deliberately lenient about what it receives (see the end of this file),
> so small differences in how you build it won't break the import.

## What you need

- Your Jam URL, e.g. `https://jam.yourname.workers.dev` (Jam → ⚙︎ Settings shows the exact import URL with a Copy button).
- Your Jam passcode.

## Build it (Shortcuts app → **+** → name it "Send playlist to Jam")

1. **Ask for Input**
   - Input type: **Text**
   - Prompt: `Which playlist? (exact name)`

2. **Get Playlist** (Music category)
   - Tap **Playlist** → **Select Variable** → **Provided Input**.

   *Prefer picking from a list instead of typing?* Set **Playlist** to **Ask Each Time**,
   and change step 1's prompt to `Name to show in Jam`. Then you pick the playlist, and the
   name you type is what Jam shows. Use the same name next time to refresh it.

3. **Repeat with Each**: input = the **Playlist** output of step 2 (Shortcuts usually fills this in).

   Inside the repeat:

   4. **Text**. Type the following, inserting variables where shown in ⟨ ⟩.
      To insert one: tap **Variables** above the keyboard → **Repeat Item** → tap the
      inserted **Repeat Item** bubble → pick the property (Title / Artist / Album / Duration).

      ```
      ⟨Repeat Item › Title⟩ ||| ⟨Repeat Item › Artist⟩ ||| ⟨Repeat Item › Album⟩ ||| ⟨Repeat Item › Duration⟩
      ```
      (Three pipe characters `|||` between the fields, all on one line.)

   5. **Add to Variable**: variable name `Tracks`, input = **Text** (from step 4).

6. *(End Repeat)*

7. **Combine Text**: combine **Tracks** with **New Lines**.

8. **Get Contents of URL**
   - URL: `https://<your-jam-url>/api/playlists/import`
   - Tap **Show More**:
     - Method: **POST**
     - Headers → **Add new header**: key `x-passcode`, value = your Jam passcode
     - Request Body: **JSON**, with two **Text** fields:
       - `name` → **Provided Input** (from step 1)
       - `tracks` → **Combined Text** (from step 7)

9. **Show Result**: show **Contents of URL**.
   You should see something like: `Imported "Road Trip": 42 songs. Open the jam app → Playlists.`

Optional: add the Shortcut to your Home Screen (Shortcut → **⌄** → **Add to Home Screen**).

The first run asks permission to access Apple Music and to connect to your Jam domain. Tap **Allow**.

## What the server receives

```json
{
  "name": "Road Trip",
  "tracks": "Bohemian Rhapsody ||| Queen ||| A Night at the Opera ||| 354.32\nDancing Queen ||| ABBA ||| Arrival ||| 3:51"
}
```

It also accepts a "real" JSON array, if you'd rather build one with Dictionary actions:

```json
{ "name": "Road Trip",
  "tracks": [ { "title": "Bohemian Rhapsody", "artist": "Queen", "album": "A Night at the Opera", "duration": 354.32 } ] }
```

Durations may be seconds (`354.32`), `m:ss`, `h:mm:ss`, `5 min 54 sec`, or milliseconds.
Field names are case-insensitive (`Title`/`title`/`name` all work).

## Troubleshooting

| Shortcut shows | Fix |
| --- | --- |
| `Not allowed: add a header named x-passcode…` | Header missing or passcode wrong (watch for a trailing space or autocorrect capitalisation). |
| `Import failed: No songs found in "tracks"` | Step 5 must add to **Tracks**, and step 8's `tracks` field must be **Combined Text**. |
| `Import failed: Missing playlist "name"` | Step 8's `name` field is empty. |
| `… (12 without a duration)` | Fine. Matching just asks you to confirm those songs more often. |
| Very long playlists are slow | It's the repeat loop on the phone. Max 3000 songs per playlist. |
