# Mesh Mold Maker

A browser app that turns a flat mesh design (SVG) into the parts needed to heat-form it:
the printable flat mesh blank plus the molds for the chosen shape. Everything is computed
in the browser, so the built app is just static files you can host anywhere and embed in Webflow.

Shapes (pick one, preview it live, fine-tune it):

| Shape | What it makes | Parts |
| --- | --- | --- |
| Dome | Round cap; the design is cut to a circle | blank, cavity, plug, clamp ring |
| Pillow | The design's rectangle pressed into a soft bump | blank, cavity, plug, clamp ring |
| Curved panel | Bends along width or height, 10–180°; no stretch | blank, cavity, plug |
| Full wrap | Rolls into a ring/lantern with a glue tab | blank, mandrel, 2 clamp shells |
| Flat | No forming | blank |

Draw designs in black on white: **black is plastic, white is open**. The design's own outline (e.g. a
rounded rectangle border) becomes the part's outline. Set the width or the height; the other follows
the design's proportions. Unitless Illustrator SVGs are read at 72 units per inch, like Illustrator.

Still to come from the spec: pre-distortion for stretching shapes, splitting into pieces, connectors.

## What's in this folder

| Path | What it is |
| --- | --- |
| `src/` | App source (React + TypeScript) |
| `src/geometry/build.ts` | All part geometry (manifold-3d), runs in a web worker |
| `src/pattern/` | SVG import and tiling |
| `src/export/` | STL writer and zip |
| `dist/` | **Ready-to-host build.** Upload this folder's contents; no build needed |
| `webflow-embed.html` | The snippet to paste into a Webflow Code Embed |
| `HOSTING.md` | Step-by-step: GitHub Pages → Webflow |
| `.github/workflows/deploy.yml` | Builds, tests and publishes to GitHub Pages on every push |
| `scripts/smoke.mts` | Geometry test (`npm test`) |

## Set it up on another computer

You need Node.js 22.18 or newer (`node -v` to check; get it from nodejs.org).

```bash
cd mesh-mold-maker
npm install        # recreates node_modules (not included in the zip)
npm run dev        # open the printed localhost address to use and edit the app
npm test           # builds every part for a few test domes and checks they're watertight
npm run build      # writes a fresh dist/ folder
```

## Put it online (needed for Webflow)

**Your setup: follow `HOSTING.md`** (GitHub Pages → Webflow, with exact commands). Other options:

Webflow can't host the app's JavaScript and WebAssembly files, and its Code Embed is limited to
50,000 characters, so the app lives on a static host and Webflow shows it in an iframe.
Any static host works. Upload the **contents** of `dist/` (index.html, favicon.svg, assets/):

- **Netlify**: drag the `dist` folder onto app.netlify.com/drop.
- **Cloudflare Pages**: create a project → "Upload assets" → choose `dist`.
- **GitHub Pages**: put the `dist` contents in a repo (or a `mesh-mold-maker/` sub-folder of your site
  repo) and turn on Pages.
- **Your own server / existing site host**: copy `dist` to a folder such as `/mesh-mold-maker/`.

All paths in the build are relative, so it works at a domain root or in any sub-folder.

## Embed in Webflow

1. Open `webflow-embed.html` and replace `https://YOUR-HOST/mesh-mold-maker/` with your hosted address.
2. In the Webflow Designer, add a **Code Embed** element where the app should appear.
3. Paste the whole snippet, Save, then Publish.

The iframe is 860 px tall on desktop. On phones the app stacks its panels and the small script in
the snippet grows the iframe to fit (the script runs on the published site, not in the Designer).
Downloads work from inside the iframe; nothing is uploaded anywhere.

## How the geometry works

- **Design**: black filled shapes are unioned into the material; its outer outline is the part shape.
  ("Black is holes" and "Lines are strands" modes use the artboard as the outline instead.)
- **Dome**: spherical cap from base diameter and height (up to a hemisphere).
- **Blank** (dome/pillow): the design inside the forming area plus a solid clamp rim with
  alignment-pin holes, extruded to the mesh thickness. Bend, wrap and flat blanks are the design alone.
- **Curved panel**: cylindrical groove cavity and matching plug; bending doesn't stretch the mesh.
- **Full wrap**: mandrel with a base plus two clamp shells with screw ears; ring diameter = length ÷ π.
- **Pillow**: bump height h·cos²(πx/2A)·cos²(πy/2B) over the design's rectangle, clamped at the rim.
- **Cavity**: block with the dome cut in, a rounded lip so strands don't tear, a pocket that locates the
  blank, integral alignment pins and a small vent hole at the bottom. Printed open side up.
- **Plug**: the dome surface offset inward by mesh thickness + clearance, with a press plate. Printed
  plate down.
- **Clamp ring**: sits on the blank's rim, over the pins.
- **Checks**: strands thinner than the minimum (shown red on the flat blank), pieces not connected to
  the rim, parts larger than the bed.
- **Formed preview**: the spec's MVP radial model (points move straight up onto the dome). The pattern
  is not pre-warped yet, so openings near the rim come out stretched; that's phase 2.

SVG rules: black fills are solid by default; switch to "Black is holes" or "Lines are strands" if
needed. White fills and a plain background rectangle are ignored. Units come from the SVG's
width in mm/cm/in; otherwise set the width yourself.
