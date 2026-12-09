"""Build the Undertale world-map tile pyramid and marker data.

Areas are placed so that every exit sits a few steps from the entrance it leads to,
using the exit/entrance points from the Undertale Wiki's interactive map data.

usage: python3 -I build.py <src_png_dir> <wiki_map_json_dir> <site_dir>
"""
import html
import json
import math
import os
import re
import shutil
import time
import sys
import urllib.parse

import numpy as np
from PIL import Image

Image.MAX_IMAGE_PIXELS = None

SRC, MAPS, SITE = sys.argv[1:4]
TILE = 256
MARGIN = 1200
GAP = 300  # world pixels between an exit and the entrance it leads to

# key, title, file, wiki data, scale-divisor, blurb
REGIONS = [
    ("ruins", "Ruins", "Ruins_map.png", "Ruins", 1,
     "Where you fall in. Puzzles, Froggits and a very kind goat mom."),
    ("snowdin", "Snowdin Forest", "Snowdin_map.png", "Snowdin", 1,
     "The snowy forest path from the Ruins door to Snowdin Town."),
    ("snowdintown", "Snowdin Town", "Snowdin_Town_map.png", "Snowdin Town", 1,
     "Shops, Grillby's, the inn and the skeleton brothers' house."),
    ("waterfall", "Waterfall", "Waterfall_map.png", "Waterfall", 1,
     "Glowing caverns, echo flowers, Temmie Village and the garbage dump."),
    ("hotland", "Hotland", "Hotland_map.png", "Hotland", 1,
     "Lava, conveyor belts, steam vents, Alphys's Lab and the spider bake sale."),
    ("mtt", "MTT Resort", "MTT_Resort_map.png", "MTT Resort", 1,
     "Mettaton's hotel, right before the CORE."),
    ("core", "CORE", "CORE_map.png", "CORE", 1,
     "The geothermal power plant. Ends at the elevator to New Home."),
    ("newhome", "New Home", "New_Home_map.png", "New Home", 1,
     "The capital: Asgore's home, the Last Corridor and the Barrier."),
    ("truelab", "True Lab", "True_Lab_map.png", "True Lab", 1,
     "Under Alphys's Lab, through the fake bathroom door (True Pacifist route)."),
    ("x_forest", "Snowdin Forest (10th Anniversary)", "Snowdin_map_Forest.png", None, 1,
     "Extra area shown in the UNDERTALE 10th Anniversary Stream."),
    ("x_home", "Home (10th Anniversary)", "Home_map.png", None, 2,
     "Extra area shown in the UNDERTALE 10th Anniversary Stream."),
    ("x_hotlandhigh", "Hotland High (10th Anniversary)", "Hotland_High_map.png", None, 2,
     "Extra area shown in the UNDERTALE 10th Anniversary Stream."),
]
RK = {r[0]: r for r in REGIONS}

# Region-local points, from the wiki's "connections" markers (Snowdin's is its "Ruins door").
EXIT = {"ruins": (10020, 40), "snowdin": (11980, 1260), "snowdintown": (3600, 1100),
        "waterfall": (24200, 800), "hotland": (7550, 320), "mtt": (1220, 100), "core": (4300, 100)}
ENTRY = {"snowdin": (40, 380), "snowdintown": (20, 1100), "waterfall": (20, 1510), "hotland": (20, 6240),
         "mtt": (1220, 1000), "core": (320, 2740), "newhome": (100, 4500)}
# How each exit joins the next area:
#   edge-right: the walkway runs off the right edge and continues from the next area's left edge,
#               so the two images butt together with the paths lined up (seamless)
#   edge-up:    the path leads up into the next area's bottom edge (stacked, seamless)
#   door / elevator: separate rooms in the game; placed close and joined by a short line
CHAIN = [("ruins", "snowdin", "door"), ("snowdin", "snowdintown", "edge-right"),
         ("snowdintown", "waterfall", "edge-right"), ("waterfall", "hotland", "edge-right"),
         ("hotland", "mtt", "edge-up"), ("mtt", "core", "edge-up"), ("core", "newhome", "elevator")]
TRUE_LAB_DOOR = (2340, 6180)   # Hotland: "Entrance to True Lab" (fake bathroom elevator)
TRUE_LAB_LOBBY = (1170, 1522)  # True Lab: lobby SAVE point, where the elevator lets out
RIVER_PERSON = {"snowdintown": (1611, 589), "waterfall": (19351, 2549), "hotland": (1031, 6469)}
SURFACE = (6340, 60)           # New Home: the Barrier / the surface

GROUPS = {  # order = legend order
    "sublocations": ("Places", "#ff4d4d", "⌂"),
    "connections": ("Exits", "#ffffff", "→"),
    "saves": ("SAVE Points", "#fbff29", "★"),
    "items": ("Items", "#f4a521", "◆"),
    "vendors": ("Shops", "#f4a521", "$"),
    "boxes": ("Dimensional Boxes", "#e0e0e0", "▣"),
    "npcs": ("NPCs", "#e05cff", "☺"),
    "enemies": ("Enemies", "#ff3b4f", "!"),
    "plot": ("Plot points", "#9aa7ff", "✦"),
    "puzzles": ("Puzzles", "#67fdfe", "?"),
    "hazards": ("Hazards", "#67fdfe", "⚠"),
    "calls": ("Phone calls", "#6f63ff", "☎"),
    "signs": ("Signs", "#34c217", "≡"),
}


def load(key):
    r = RK[key]
    im = Image.open(os.path.join(SRC, r[2])).convert("RGBA")
    if r[4] != 1:
        im = im.resize((im.width // r[4], im.height // r[4]), Image.NEAREST)
    return im


def wiki_url(article):
    page, _, frag = article.strip().partition("#")
    url = "https://undertale.wiki/w/" + urllib.parse.quote(page.replace(" ", "_"))
    if frag:
        url += "#" + urllib.parse.quote(frag.replace(" ", "_"))
    return url


def wikitext_to_html(text):
    # drop wrapper tags such as <poem>; their text stays
    text = re.sub(r"</?(poem|nowiki|center|small|big|span|div|u|s)\b[^>]*>", "", text, flags=re.I)
    out = html.escape(text, quote=False)
    out = re.sub(r"\{\{[^{}]*\}\}", "", out)

    def link(m):
        target, _, label = m.group(1).partition("|")
        return '<a href="%s" target="_blank" rel="noopener">%s</a>' % (
            html.escape(wiki_url(html.unescape(target))), label or target)

    out = re.sub(r"\[\[([^\[\]]+)\]\]", link, out)
    out = re.sub(r"\[(https?://\S+) ([^\]]+)\]", r'<a href="\1" target="_blank" rel="noopener">\2</a>', out)
    out = re.sub(r"'''(.+?)'''", r"<b>\1</b>", out)
    out = re.sub(r"''(.+?)''", r"<i>\1</i>", out)
    # leftovers from unbalanced markup on the wiki
    out = out.replace("''", "").replace("[[", "").replace("]]", "")
    out = re.sub(r"^'(?=\()", "", out)
    return out.replace("\n", "<br>")


def arc(a, b, sag, n=28):
    """Quadratic curve from a to b bowing downward by `sag`."""
    cx, cy = (a[0] + b[0]) / 2, max(a[1], b[1]) + sag
    pts = []
    for i in range(n + 1):
        t = i / n
        pts.append([round((1 - t) ** 2 * a[0] + 2 * (1 - t) * t * cx + t * t * b[0]),
                    round((1 - t) ** 2 * a[1] + 2 * (1 - t) * t * cy + t * t * b[1])])
    return pts


def run_at(line, i):
    """The contiguous stretch of art in a 1-D alpha line containing (or nearest to) index i."""
    on = np.where(line > 0)[0]
    if not len(on):
        raise ValueError("no art on this line")
    i = int(on[np.argmin(np.abs(on - i))])
    lo = hi = i
    while lo > 0 and line[lo - 1] > 0:
        lo -= 1
    while hi < len(line) - 1 and line[hi + 1] > 0:
        hi += 1
    return lo, hi


def join(a, b, how, alpha, sizes):
    """Offset of b relative to a, so b's entrance meets a's exit."""
    (ex, ey), (nx, ny) = EXIT[a], ENTRY[b]
    if how == "edge-right":
        a0, a1 = run_at(alpha[a][:, sizes[a][0] - 1], ey)    # walkway rows on a's right edge
        b0, b1 = run_at(alpha[b][:, 0], ny)                  # walkway rows on b's left edge
        print(f"  {a}->{b}: walkway {a1 - a0 + 1}px meets {b1 - b0 + 1}px")
        return sizes[a][0], a0 - b0
    if how == "edge-up":
        # The wiki's exit/entrance markers sit on the path centre lines (checked against the art),
        # so line those up horizontally and stack b's bottom edge directly on a's path end.
        top = int(np.where(alpha[a][:, ex] > 0)[0][0])       # where a's path ends going up
        bot = int(np.where(alpha[b][:, nx] > 0)[0][-1])      # where b's path reaches its bottom
        return ex - nx, top - bot - 1
    # door / elevator: just above and to the right of the exit
    return ex + GAP - nx, ey - GAP - ny


def layout(sizes, masks, alpha):
    pos = {"ruins": (0, 0)}
    links = []
    for a, b, how in CHAIN:
        dx, dy = join(a, b, how, alpha, sizes)
        pos[b] = (pos[a][0] + dx, pos[a][1] + dy)
        if how in ("door", "elevator"):
            ex = (pos[a][0] + EXIT[a][0], pos[a][1] + EXIT[a][1])
            tgt = (pos[b][0] + ENTRY[b][0], pos[b][1] + ENTRY[b][1])
            name = f"{RK[a][1]} → {RK[b][1]}" + (" (elevator)" if how == "elevator" else " (door)")
            links.append({"t": "elevator" if how == "elevator" else "path", "n": name,
                          "p": [ex, (ex[0], tgt[1]), tgt]})

    h = pos["hotland"]
    door = (h[0] + TRUE_LAB_DOOR[0], h[1] + TRUE_LAB_DOOR[1])
    pos["truelab"] = (door[0] - TRUE_LAB_LOBBY[0], h[1] + sizes["hotland"][1] + GAP)
    lobby = (pos["truelab"][0] + TRUE_LAB_LOBBY[0], pos["truelab"][1] + TRUE_LAB_LOBBY[1])
    links.append({"t": "elevator", "n": "Elevator behind the bathroom door in Alphys's Lab → True Lab",
                  "p": [door, lobby]})

    # extras: a separate, framed group below Hotland, right of the True Lab
    ex0 = pos["truelab"][0] + sizes["truelab"][0] + 2200
    ey0 = pos["truelab"][1] + 400
    pos["x_forest"] = (ex0, ey0)
    pos["x_home"] = (ex0 + sizes["x_forest"][0] + 500, ey0)
    pos["x_hotlandhigh"] = (pos["x_home"][0] + sizes["x_home"][0] + 500, ey0)

    # River Person's boat: docks in Snowdin Town, Waterfall and Hotland
    rp = {k: (pos[k][0] + v[0], pos[k][1] + v[1]) for k, v in RIVER_PERSON.items()}
    wf_bottom = pos["waterfall"][1] + sizes["waterfall"][1]
    links.append({"t": "boat", "n": "River Person's boat: Snowdin ↔ Waterfall",
                  "p": arc(rp["snowdintown"], rp["waterfall"], wf_bottom - rp["waterfall"][1] + 1800)})
    links.append({"t": "boat", "n": "River Person's boat: Waterfall ↔ Hotland",
                  "p": arc(rp["waterfall"], rp["hotland"], 1500)})
    links.append({"t": "boat", "n": "River Person's boat: Snowdin ↔ Hotland",
                  "p": arc(rp["snowdintown"], rp["hotland"], wf_bottom - rp["hotland"][1] + 3600)})

    # check that no two areas' actual art overlaps (bounding boxes may; they're mostly empty)
    keys = list(pos)
    for i, a in enumerate(keys):
        for b in keys[i + 1:]:
            ax0, ay0 = pos[a]; ax1, ay1 = ax0 + sizes[a][0], ay0 + sizes[a][1]
            bx0, by0 = pos[b]; bx1, by1 = bx0 + sizes[b][0], by0 + sizes[b][1]
            x0, y0, x1, y1 = max(ax0, bx0), max(ay0, by0), min(ax1, bx1), min(ay1, by1)
            if x0 >= x1 or y0 >= y1:
                continue
            ma = masks[a][(y0 - ay0) // 10:(y1 - ay0) // 10, (x0 - ax0) // 10:(x1 - ax0) // 10]
            mb = masks[b][(y0 - by0) // 10:(y1 - by0) // 10, (x0 - bx0) // 10:(x1 - bx0) // 10]
            n = min(ma.shape[0], mb.shape[0]), min(ma.shape[1], mb.shape[1])
            hit = int((ma[:n[0], :n[1]] & mb[:n[0], :n[1]]).sum())
            print(f"  bbox overlap {a}/{b}: {hit} overlapping art cells" + ("  <-- COLLISION" if hit else ""))

    # normalise so everything starts at MARGIN
    minx = min(pos[k][0] for k in pos)
    miny = min(min(pos[k][1] for k in pos), min(p[1] for l in links for p in l["p"]) - 600)
    sx, sy = MARGIN - minx, MARGIN - miny
    pos = {k: (v[0] + sx, v[1] + sy) for k, v in pos.items()}
    for l in links:
        l["p"] = [[p[0] + sx, p[1] + sy] for p in l["p"]]
    return pos, links, (sx, sy)


# where an area's title goes: above the art starting at this local x, or below the area
LABEL_AT = {"ruins": 0, "snowdintown": 0, "waterfall": 4200, "truelab": "below"}


def label_spot(key, pos, mask, size):
    """Above the art near where you walk in (or LABEL_AT), so titles sit next to their area."""
    if LABEL_AT.get(key) == "below":
        return [pos[key][0], pos[key][1] + size[1] + 80, 1]
    ex = LABEL_AT.get(key, ENTRY.get(key, (0, 0))[0])
    c0, c1 = max(0, (ex - 200) // 10), (ex + 2400) // 10
    rows = np.where(mask[:, c0:c1].any(1))[0]
    top = int(rows[0]) * 10 if len(rows) else 0
    cols = np.where(mask[:, c0:c1].any(0))[0]
    left = (c0 + int(cols[0])) * 10 if len(cols) else 0
    return [pos[key][0] + left, pos[key][1] + top - 50, 0]


def main():
    sizes, masks, alpha = {}, {}, {}
    chained = {k for a, b, _ in CHAIN for k in (a, b)}
    for r in REGIONS:
        im = load(r[0])
        sizes[r[0]] = im.size
        masks[r[0]] = np.asarray(im.resize((math.ceil(im.width / 10), math.ceil(im.height / 10)), Image.BOX))[..., 3] > 8
        if r[0] in chained:
            alpha[r[0]] = np.asarray(im.getchannel("A"))
        im.close()
    pos, links, _ = layout(sizes, masks, alpha)
    alpha.clear()

    W = max(pos[k][0] + sizes[k][0] for k in pos) + MARGIN
    H = max(max(pos[k][1] + sizes[k][1] for k in pos), max(p[1] for l in links for p in l["p"])) + MARGIN
    ZMAX = math.ceil(math.log2(max(W, H) / TILE))
    print("world", W, H, "zmax", ZMAX)

    tiles_dir = os.path.join(SITE, "tiles")
    if os.path.isdir(tiles_dir):
        shutil.rmtree(tiles_dir)
    present = {z: set() for z in range(ZMAX + 1)}

    # --- native zoom: cut each region into world-aligned tiles, compositing shared tiles
    for r in REGIONS:
        im = load(r[0])
        ox, oy = pos[r[0]]
        tx0, ty0 = ox // TILE, oy // TILE
        tx1, ty1 = (ox + im.width - 1) // TILE, (oy + im.height - 1) // TILE
        n = 0
        for ty in range(ty0, ty1 + 1):
            for tx in range(tx0, tx1 + 1):
                crop = im.crop((tx * TILE - ox, ty * TILE - oy, tx * TILE - ox + TILE, ty * TILE - oy + TILE))
                if crop.getextrema()[3][1] == 0:
                    continue
                path = os.path.join(tiles_dir, str(ZMAX), str(tx), "%d.webp" % ty)
                os.makedirs(os.path.dirname(path), exist_ok=True)
                if (tx, ty) in present[ZMAX]:
                    base = Image.open(path).convert("RGBA")
                    base.alpha_composite(crop)
                    crop = base
                crop.save(path, "WEBP", lossless=True, method=4)
                present[ZMAX].add((tx, ty))
                n += 1
        print(r[0], im.size, "at", pos[r[0]], n, "tiles")
        im.close()

    # --- lower zooms from children
    for z in range(ZMAX - 1, -1, -1):
        for px, py in {(x // 2, y // 2) for x, y in present[z + 1]}:
            canvas = Image.new("RGBA", (TILE * 2, TILE * 2), (0, 0, 0, 0))
            for dx in (0, 1):
                for dy in (0, 1):
                    c = (px * 2 + dx, py * 2 + dy)
                    if c in present[z + 1]:
                        with Image.open(os.path.join(tiles_dir, str(z + 1), str(c[0]), "%d.webp" % c[1])) as t:
                            canvas.paste(t.convert("RGBA"), (dx * TILE, dy * TILE))
            path = os.path.join(tiles_dir, str(z), str(px), "%d.webp" % py)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            canvas.resize((TILE, TILE), Image.BOX).save(path, "WEBP", lossless=True, method=4)
            present[z].add((px, py))
        print("z", z, len(present[z]))

    # --- markers
    markers = []
    for r in REGIONS:
        if not r[3]:
            continue
        ox, oy = pos[r[0]]
        d = json.load(open(os.path.join(MAPS, r[3] + ".json")))
        for g, items in d["markers"].items():
            if g not in GROUPS:
                continue
            for m in items:
                markers.append({
                    "r": r[0], "g": g, "n": m["name"],
                    "x": round(m["x"] + ox, 1), "y": round(m["y"] + oy, 1),
                    "d": wikitext_to_html(m.get("description", "")),
                    "a": wiki_url(m["article"]) if m.get("article") else None,
                })

    # --- start / end / extras frame
    rm = masks["ruins"]
    ys, xs = np.where(rm[(rm.shape[0] - 40):, :60])  # first room: bottom-left corner of the Ruins
    start = [pos["ruins"][0] + int(xs.min()) * 10, pos["ruins"][1] + (rm.shape[0] - 40 + int(ys.max())) * 10 + 120]
    surface = [pos["newhome"][0] + SURFACE[0], pos["newhome"][1] + SURFACE[1] - 80]
    xk = [k for k in pos if k.startswith("x_")]
    frame = [min(pos[k][0] for k in xk) - 400, min(pos[k][1] for k in xk) - 900,
             max(pos[k][0] + sizes[k][0] for k in xk) + 400, max(pos[k][1] + sizes[k][1] for k in xk) + 400]
    notes = [
        {"x": start[0], "y": start[1], "t": "▼ YOU FELL HERE", "c": "start"},
        {"x": surface[0], "y": surface[1], "t": "THE SURFACE ▲", "c": "end"},
        {"x": frame[0] + 60, "y": frame[1] + 420,
         "t": "10th Anniversary extras", "c": "extra"},
    ]

    data = {
        "world": [W, H], "tile": TILE, "zmax": ZMAX, "v": str(int(time.time())),
        "tiles": {z: sorted("%d/%d" % t for t in present[z]) for z in range(ZMAX + 1)},
        "regions": [{"k": r[0], "t": r[1], "b": r[5], "x": pos[r[0]][0], "y": pos[r[0]][1],
                     "w": sizes[r[0]][0], "h": sizes[r[0]][1], "extra": r[3] is None,
                     "l": label_spot(r[0], pos, masks[r[0]], sizes[r[0]])} for r in REGIONS],
        "groups": [{"k": k, "t": v[0], "c": v[1], "i": v[2]} for k, v in GROUPS.items()],
        "links": links, "notes": notes, "frame": frame,
        "markers": markers,
    }
    with open(os.path.join(SITE, "data.js"), "w") as f:
        f.write("window.UT_DATA = " + json.dumps(data, separators=(",", ":"), ensure_ascii=False) + ";\n")
    print("markers", len(markers))


main()
