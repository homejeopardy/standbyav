# Standby AV

Sound and projection for the school show, in Google Chrome, from one cue list and one GO.
Live at https://homejeopardy.github.io/standbyav/ (the about page is `about.html`).

- **Sound:** cues with level, fades, start/end points and loops, sent to the chosen output.
  With the SQ5+ on USB, mains go to USB 1–2 and monitors to USB 3–4.
- **Projection:** one window per projector, corner pin, masks, test grid, brightness,
  videos, pictures, text, colour, a moving spotlight, blackout and Stage View.
- **Shows** are kept in the browser (IndexedDB) and copied between computers through a
  private GitHub repository (`js/github.js`).

No build step and no libraries: open `index.html` from any static server.
`page.html` is the about page's source; `./build.sh` turns it into `about.html`.
Local preview: `python3 -m http.server 8796`.
