# Hosting Mesh Mold Maker: GitHub Pages → Webflow

Do these steps on the computer with your website tools. It takes about 15 minutes the first time and
uses only your free GitHub account (no Vercel). After that, every `git push` rebuilds and republishes the
app automatically, and your Webflow page shows the new version.

```
GitHub repo  →  GitHub Actions builds it  →  GitHub Pages serves it  →  Webflow page (iframe embed)
```

## 1. Unzip and check it runs

```bash
unzip mesh-mold-maker.zip
cd mesh-mold-maker
node -v            # needs v22.18 or newer
npm install
npm test           # should end with "zip round trip true"
npm run dev        # optional: open the localhost link to try it
```

## 2. Put it on GitHub

On github.com create a new **empty, public** repository called `mesh-mold-maker` (no README, no
.gitignore). On the free plan, GitHub Pages only works for public repos. The code is visible, but it holds
no secrets. Then, in the `mesh-mold-maker` folder:

```bash
git init -b main
git add .
git commit -m "Mesh Mold Maker phase 1"
git remote add origin https://github.com/YOUR-GITHUB-NAME/mesh-mold-maker.git
git push -u origin main
```

`node_modules` and `dist` are left out on purpose (see `.gitignore`); GitHub builds `dist` itself.

## 3. Turn on GitHub Pages (one time)

1. In the repo: **Settings → Pages**.
2. Under **Build and deployment → Source**, choose **GitHub Actions**.
3. Go to the **Actions** tab. If the "Deploy to GitHub Pages" run failed because Pages wasn't on yet,
   open it and click **Re-run all jobs**.
4. When it goes green (about 1–2 minutes), the app is live at
   `https://YOUR-GITHUB-NAME.github.io/mesh-mold-maker/`. Open it and check the dome preview appears.

Optional, nicer address: **Settings → Pages → Custom domain**, e.g. `tools.yourdomain.com`, then add the
CNAME record GitHub shows you at your DNS provider. Use that address in step 4 instead.

## 4. Embed in Webflow

1. Open `webflow-embed.html` and replace `https://YOUR-HOST/mesh-mold-maker/` with your Pages address,
   e.g. `https://YOUR-GITHUB-NAME.github.io/mesh-mold-maker/` (keep the trailing slash).
2. Webflow Designer → add a **Code Embed** element where the app should go → paste the whole file → Save.
3. **Publish**, then check the live page. (The Designer shows the iframe, but the small resize script only
   runs on the published site.)

## Updating later

Edit the code, then:

```bash
npm test && git add . && git commit -m "Describe the change" && git push
```

GitHub rebuilds and republishes in a minute or two (watch the Actions tab). The Webflow embed doesn't
need to change. If a test fails during the build, the live site stays on the last good version.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Actions run fails at "deploy" with a Pages error | Settings → Pages → Source must be **GitHub Actions**, then re-run |
| Pages option missing for the repo | The repo is private; make it public (Settings → General → Danger Zone → Change visibility) |
| Page shows 404 | Wait a minute after the first green run; check the address ends in `/mesh-mold-maker/` |
| Webflow shows a blank box | Check the `src` address opens on its own; it must be `https://` and end with `/` |
| Embed is cut off on phones | Make sure you published; the resize script doesn't run in the Designer |

## Other free hosts (no build step)

`dist/` in the zip is already built. You can also drag that folder onto Netlify Drop or Cloudflare Pages
"Upload assets". You'd re-upload it by hand after each change, though, so GitHub Pages is less work.
