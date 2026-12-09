# Undertale world map

An interactive, zoomable map of the whole Undertale world, with searchable markers.
Contains spoilers for everything.

Open it at the GitHub Pages address for this repository.

## Credits

- Area maps and marker text: [Undertale Wiki](https://undertale.fandom.com/) contributors, CC BY-SA 4.0.
- UNDERTALE © Toby Fox. This is an unofficial fan project, not affiliated with or endorsed by Toby Fox.
- Map rendering: [Leaflet](https://leafletjs.com/) (BSD-2-Clause). Font: Pixel Operator by Jayvee Enaguas (CC0).

## Running locally

```
python3 serve.py            # this computer only
python3 serve.py 8791 --lan # any device on your network
```

`tools/build.py` rebuilds `tiles/` and `data.js` from the wiki's map images and marker JSON.
