#!/usr/bin/env python3
"""Playwright smoke test + screenshots for viewer_standalone.html opened via file://.

Verifies (pixel statistics, not just "no exception"):
  * every visible WebGL canvas is non-blank (non-black ratio + std + colour-label pixels)
  * no console errors / page errors
  * table click moves the crosshair to the lesion centroid
  * threshold slider changes the table & the displayed overlay
  * feedback export/import round trip
  * reader-UX features: auto-selected lesion on open, outline/fill + hold-Space hide, unbroken swipe
    crosshair, keyboard shortcuts, inline correction, focus zoom, W/L, status bar, sorting/filter chips,
    masked subtraction image, 2D/3D labels
Usage: python scripts/screenshot.py [path/to/page.html]
"""
import io, json, os, sys, time
import numpy as np
from PIL import Image
from playwright.sync_api import sync_playwright

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
PAGE = os.path.abspath(sys.argv[1]) if len(sys.argv) > 1 else os.path.join(ROOT, "viewer_standalone.html")
OUT = os.path.join(ROOT, "screenshots"); os.makedirs(OUT, exist_ok=True)
ARGS = ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist", "--enable-webgl"]
TYPE_RGB = {"new": (255, 77, 79), "enlarged": (255, 159, 26), "shrunk": (61, 139, 255),
            "vanished": (25, 211, 218), "stable": (154, 164, 178)}
log, checks = [], []


def check(name, ok, detail=""):
    checks.append(dict(check=name, ok=bool(ok), detail=detail)); print(("PASS " if ok else "FAIL ") + name, detail)


def stats(png_bytes):
    a = np.asarray(Image.open(io.BytesIO(png_bytes)).convert("RGB")).astype(float)
    lum = a.mean(2)
    return dict(nonblack=float((lum > 25).mean()), std=float(lum.std()), mean=float(lum.mean()), arr=a)


def saturated(a, thr=70):
    """Count strongly coloured pixels (label overlays); greyscale anatomy has max-min ~ 0."""
    return int(((a.max(2) - a.min(2)) > thr).sum())


def near(a, rgb, tol=40):
    return int((np.abs(a - np.array(rgb)).sum(2) < tol).sum())


def canvas_check(pg, sel, name, min_nonblack=0.04):
    s = stats(pg.locator(sel).screenshot())
    check(f"canvas non-empty: {name}", s["nonblack"] > min_nonblack and s["std"] > 8,
          f"nonblack={s['nonblack']:.3f} std={s['std']:.1f}")
    return s


def shot(pg, name):
    path = os.path.join(OUT, name); pg.screenshot(path=path); print("saved", path)


GREEN = lambda a: (a[..., 1] > 190) & (a[..., 0] < 140) & (a[..., 2] > 90) & (a[..., 2] < 230)


def ev(pg, js):
    return pg.evaluate(js)


def label_px(a):
    """Pixels close to a change-type colour (or the yellow highlight)."""
    cols = [c for k, c in TYPE_RGB.items() if k != "stable"] + [(255, 230, 109)]  # grey "stable" excluded: anatomy is grey
    return sum(near(a, c, 70) for c in cols)


def set_thr(pg, v):
    pg.evaluate(f"(()=>{{const e=document.querySelector('#thr');e.value={v};e.dispatchEvent(new Event('input'))}})()"); pg.wait_for_timeout(900)


def new_page(ctx):
    pg = ctx.new_page()
    pg.on("console", lambda m: log.append((m.type, m.text)))
    pg.on("pageerror", lambda e: log.append(("pageerror", str(e))))
    return pg


def open_viewer(ctx, page=PAGE, query=""):
    pg = new_page(ctx); pg.goto("file://" + page + query)
    pg.wait_for_function("window.__lcv && window.__lcv.ready", timeout=120000); pg.wait_for_timeout(2000)
    return pg


def check_flicker_pause(pg):
    for phase in (0, 1):
        before, after = pg.wait_for_function("""phase => {
          if (window.__lcv.state.flickerPhase !== phase) return null
          const $ = id => document.getElementById(id)
          const visibleFrame = () => {
            const stage = $('stage').getBoundingClientRect()
            const image = document.elementFromPoint(stage.x + stage.width / 2, stage.y + stage.height / 2)
            const tags = ['tagA', 'tagB'].filter(id => {
              const style = getComputedStyle($(id))
              return style.visibility === 'visible' && style.display !== 'none'
            })
            return [image?.id, ...tags]
          }
          const before = visibleFrame()
          $('flickPlay').click()
          return [before, visibleFrame()]
        }""", arg=phase, timeout=10000).json_value()
        expected = ["cvA", "tagA"] if phase == 0 else ["cvB", "tagB"]
        check(f"pausing flicker on t{phase} preserves the visible canvas and label",
              before == after == expected, f"{before} -> {after}")
        pg.locator("#flickPlay").dispatch_event("click")


def check_reference_gt_toggles(pg):
    masks = []
    for source in ("gt", "none", "gt", "ai", "gt"):
        pg.click(f'#srcSeg [data-s="{source}"]')
        masks.append(ev(pg, """[window.__lcv.nvA, window.__lcv.nvB].map(nv => {
            const img = nv.volumes[1].img, labels = []
            for (let i = 0; i < img.length; i++) {
                if (img[i] >= 1 && img[i] <= 5) labels.push([i, img[i]])
            }
            return labels
        })"""))
    gt, off, after_off, _, after_ai = masks
    counts = [list(map(len, pair)) for pair in (gt, off, after_off, after_ai)]
    check("Reference GT class labels survive Off and AI toggles in both panes",
          all(gt) and not any(off) and gt == after_off == after_ai,
          f"GT, Off, GT after Off, GT after AI (baseline/follow-up voxel counts): {counts}")
    pg.click('#srcSeg [data-s="ai"]')


def check_help_focus(pg):
    def focus_in_help():
        return ev(pg, "document.querySelector('#help').contains(document.activeElement)")

    pg.click("#helpBtn")
    check("shortcuts dialog takes focus on open", focus_in_help())
    for key in ("Tab", "Shift+Tab"):
        pg.keyboard.press(key)
        focused = ev(pg, "document.activeElement.tagName + '#' + document.activeElement.id")
        check(f"{key} keeps focus inside the shortcuts dialog", focus_in_help(), focused)
    pg.keyboard.press("Escape")
    check("Escape closes shortcuts dialog and restores focus to its button",
          not pg.locator("#help").is_visible() and pg.locator("#helpBtn").evaluate("(el) => el === document.activeElement"))

    opener = pg.locator("#nextL")
    opener.focus()
    pg.keyboard.press("?")
    keyboard_opened = focus_in_help()
    pg.keyboard.press("?")
    check("'?' opens and closes shortcuts dialog and restores the previous focus",
          keyboard_opened and not pg.locator("#help").is_visible() and opener.evaluate("(el) => el === document.activeElement"))

    pg.click("#helpBtn")
    dialog = pg.locator("#help")
    dialog.evaluate("(el) => el.style.maxHeight = '150px'")
    for key in ("Tab", "Shift+Tab"):
        scrolled = dialog.evaluate("(el) => { el.scrollTop = el.scrollHeight; return el.scrollTop > 150 }")
        pg.keyboard.press(key)
        visible = dialog.evaluate("""(el) => {
            const close = el.querySelector('#helpClose').getBoundingClientRect()
            const dialog = el.getBoundingClientRect()
            return close.top >= dialog.top && close.bottom <= dialog.bottom
        }""")
        check(f"{key} scrolls the focused Close button back into view", scrolled and visible and focus_in_help())
    dialog.evaluate("(el) => el.style.removeProperty('max-height')")
    pg.keyboard.press("Escape")


def check_help_without_show_modal(b):
    """Safari < 15.4 has no HTMLDialogElement: no showModal/close/open and no UA rule hiding a closed <dialog>."""
    ctx = b.new_context(viewport={"width": 1680, "height": 960})
    ctx.add_init_script("""for (const k of ['show', 'showModal', 'close', 'open']) delete HTMLDialogElement.prototype[k]""")
    pg = open_viewer(ctx)
    pg.add_style_tag(content="dialog:not([open]) { display: block }")
    help_visible = lambda: pg.locator("#help").is_visible()
    focus_in_help = lambda: ev(pg, "document.querySelector('#help').contains(document.activeElement)")
    check("no showModal: closed shortcuts dialog stays hidden", ev(pg, "typeof HTMLDialogElement.prototype.showModal") == "undefined" and not help_visible())
    pg.click("#helpBtn")
    check("no showModal: button opens shortcuts dialog and focuses it", help_visible() and focus_in_help())
    shot(pg, "09c_help_no_showmodal.png")
    pg.keyboard.press("Tab")
    check("no showModal: Tab keeps focus inside the shortcuts dialog", focus_in_help())
    pg.keyboard.press("Escape")
    check("no showModal: Escape closes and restores focus to its button",
          not help_visible() and pg.locator("#helpBtn").evaluate("(el) => el === document.activeElement"))
    opener = pg.locator("#nextL")
    opener.focus()
    pg.keyboard.press("?")
    opened = help_visible() and focus_in_help()
    pg.keyboard.press("?")
    check("no showModal: '?' opens and closes and restores the previous focus",
          opened and not help_visible() and opener.evaluate("(el) => el === document.activeElement"))
    sel = ev(pg, "window.__lcv.state.selected")
    pg.click("#helpBtn")
    pg.mouse.click(5, 300)
    check("no showModal: clicking outside closes the dialog without touching the page",
          not help_visible() and ev(pg, "window.__lcv.state.selected") == sel)
    pg.close(); ctx.close()


def main():
    with sync_playwright() as p:
        b = p.chromium.launch(args=ARGS)
        phone = b.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True)
        mobile = open_viewer(phone)
        check("390px phone: viewer opens at the top of the page", ev(mobile, "scrollY === 0"))
        for mode in ("side", "3d"):
            if mode == "3d":
                mobile.locator('[data-mode="3d"]').tap()
            layout = ev(mobile, """() => {
                const {width, height} = document.querySelector('#stageWrap').getBoundingClientRect();
                const offscreen = [...document.querySelectorAll('header button, #toolbar button')]
                    .filter(b => b.offsetWidth)
                    .filter(b => { const r = b.getBoundingClientRect(); return r.left < 0 || r.right > innerWidth; })
                    .map(b => b.textContent.trim());
                return {scrollWidth: document.documentElement.scrollWidth, width, height, offscreen};
            }""")
            check(f"390px phone: viewer and controls fit in {mode} mode",
                  layout["scrollWidth"] == 390 and layout["width"] >= 320 and layout["height"] >= 240
                  and not layout["offscreen"], str(layout))
            if layout["offscreen"]:
                break
        phone.close()
        ctx = b.new_context(viewport={"width": 1680, "height": 960}, accept_downloads=True)
        pg = open_viewer(ctx)
        gl = pg.evaluate("(()=>{const c=document.createElement('canvas');const g=c.getContext('webgl2');return g?g.getParameter(g.VERSION):null})()")
        check("WebGL2 available", bool(gl), str(gl))
        check("page opened from file://", pg.url.startswith("file://"), pg.url)

        # ---- 1. opens on a representative lesion (UX #1) + header/interval (#10)
        sel = ev(pg, "window.__lcv.state.selected"); rep = ev(pg, "window.__lcv.rep()")
        row_sel = pg.locator("#tbl tbody tr.sel").get_attribute("data-id")
        typ = ev(pg, "(()=>{const r=window.__lcv.rowsAll.find(x=>x.id===window.__lcv.state.selected);return [r.type,r.delta_pct]})()")
        check("lesion auto-selected on open (enlarged, large Δ) and table row highlighted", sel == rep and row_sel == sel and typ[0] == "enlarged" and typ[1] > 100, f"{sel} {typ}")
        d = ev(pg, """(()=>{const l=window.__lcv,nv=l.nvB,r=l.rowsAll.find(x=>x.id===l.state.selected);const mm=nv.frac2mm(nv.scene.crosshairPos);
            return Math.hypot(mm[0]-r.centroid_mm[0],mm[1]-r.centroid_mm[1],mm[2]-r.centroid_mm[2])})()""")
        check("crosshair on the auto-selected lesion centroid", d < 1.6, f"{d:.2f} mm")
        check("default language is English (no storage, no ?lang)", ev(pg, "window.__lcv.i18n.getLang()") == "en" and ev(pg, "document.documentElement.lang").startswith("en"))
        check("header shows follow-up interval (synthetic)", "12" in pg.inner_text("#interval") and ("synthetic" in pg.inner_text("#interval") or "months" in pg.inner_text("#interval")), pg.inner_text("#interval"))
        pan = ev(pg, "Array.from(window.__lcv.nvB.scene.pan2Dxyzmm)")
        xh = ev(pg, "window.__lcv.xhairInfo()"); x = [q for q in xh if q["pane"] == "#cvB"][0]
        off = np.hypot(x["x"] - (x["x0"] + x["x1"]) / 2, x["y"] - (x["y0"] + x["y1"]) / 2)
        check("focus zoom active on open and lesion centred (UX #7)", abs(pan[3] - 2) < 1e-6 and off < 15, f"zoom={pan[3]} off-centre={off:.1f}px")
        sA = canvas_check(pg, "#cvA", "baseline (t0)"); sB = canvas_check(pg, "#cvB", "follow-up (t1)")
        a_out = label_px(sB["arr"])
        check("label-overlay colour pixels present in t1 pane (outline default)", a_out > 100, f"label px={a_out}")
        st = ev(pg, "document.querySelector('#stPos').textContent"); stv = ev(pg, "document.querySelector('#stVal').textContent")
        check("status bar shows vox/mm and FLAIR values (UX #8)", "vox" in st and "mm" in st and "t0" in stv and "t1" in stv, st + " | " + stv)
        orient = pg.inner_text("#convTag"); r0 = ev(pg, "window.__lcv.nvA.opts.isRadiologicalConvention")
        check("radiological convention tag + niivue convention flag (UX #8)", "Radiological" in orient and r0 is True, orient[:40])
        shot(pg, "01_side_by_side.png")

        check_reference_gt_toggles(pg)

        # ---- 2. outline / fill / hold-Space (UX #2)
        n_out = ev(pg, "window.__lcv.nvB.volumes[1].img.reduce((a,v)=>a+(v>0),0)")
        pg.keyboard.down("Space"); pg.wait_for_timeout(700)
        s_hold = stats(pg.locator("#cvB").screenshot()); a_hold = label_px(s_hold["arr"])
        op_hold = ev(pg, "window.__lcv.nvB.volumes[1].opacity")
        shot(pg, "02b_hold_space_overlay_hidden.png")
        pg.keyboard.up("Space"); pg.wait_for_timeout(700)
        a_back = label_px(stats(pg.locator("#cvB").screenshot())["arr"])
        check("holding Space hides overlay, releasing restores it", op_hold == 0 and a_hold < 0.1 * a_out and a_back > 0.8 * a_out, f"hold={a_hold} (op {op_hold}) before={a_out} after={a_back}")
        pg.keyboard.press("o"); pg.wait_for_timeout(900)
        n_fill = ev(pg, "window.__lcv.nvB.volumes[1].img.reduce((a,v)=>a+(v>0),0)"); op_fill = ev(pg, "window.__lcv.state.labOp")
        check("fill mode paints more voxels than outline; default fill opacity ~0.35", n_fill > 1.5 * n_out and abs(op_fill - 0.35) < 0.01, f"outline={n_out} fill={n_fill} opacity={op_fill}")
        shot(pg, "02a_fill_mode.png")
        pg.keyboard.press("o"); pg.wait_for_timeout(500)

        # ---- 3. W/L display, presets, reset (UX #9)
        wl0 = pg.inner_text("#wlVal"); m0 = stats(pg.locator("#cvB").screenshot())["mean"]
        pg.click("#wlFlair"); pg.wait_for_timeout(700); wl1 = pg.inner_text("#wlVal"); m1 = stats(pg.locator("#cvB").screenshot())["mean"]
        shot(pg, "09b_wl_flair_preset.png")
        pg.click("#wlReset"); pg.wait_for_timeout(700); wl2 = pg.inner_text("#wlVal")
        check("W/L readout, FLAIR preset changes display, reset restores", wl0 == wl2 == "135 / 68" and wl1 != wl0 and abs(m1 - m0) > 1, f"{wl0} -> {wl1} -> {wl2}; mean {m0:.1f}->{m1:.1f}")

        # ---- 4. left/right convention toggle
        pg.click("#convBtn"); pg.wait_for_timeout(500)
        r1 = ev(pg, "window.__lcv.nvA.opts.isRadiologicalConvention"); t1 = pg.inner_text("#convTag")
        pg.click("#convBtn"); pg.wait_for_timeout(500)
        check("L/R convention toggles (radiological <-> neurological)", r1 is False and "Neurological" in t1 and ev(pg, "window.__lcv.nvA.opts.isRadiologicalConvention") is True)

        # ---- 5. sorting, chips, nav buttons (UX #4 / #10)
        rows = pg.locator("#tbl tbody tr:not(.corr)")
        first = [rows.nth(i).inner_text() for i in range(4)]
        n_an = int(ev(pg, "window.__lcv.rowsAll.filter(r=>/Missed|Called|AI-only/.test(document.querySelector('#tbl tbody tr[data-id=\"'+r.id+'\"]')?.innerText||'')).length"))
        check("default order puts AI anomalies first (missed / type-mismatch / AI-only)", all(("Missed" in t or "Called" in t or "AI-only" in t) for t in first) and n_an == 4, f"first4 anomalies, total anomalies={n_an}")
        chips = {c.get_attribute("data-f"): c.inner_text() for c in pg.locator("#chips button").all()}
        pg.click('#chips [data-f="enlarged"]'); pg.wait_for_timeout(300)
        shown = [r.get_attribute("data-id") for r in pg.locator("#tbl tbody tr:not(.corr)").all()]
        pg.click('#chips [data-f="enlarged"]'); pg.wait_for_timeout(300)
        shown_all = pg.locator("#tbl tbody tr:not(.corr)").count()
        check("type chips filter the table (enlarged -> 4 rows; click again -> all 22)", len(shown) == 4 and shown_all == 22 and len(chips) == 8, f"{shown}; chips={list(chips)}")
        sel0 = ev(pg, "window.__lcv.state.selected")
        pg.keyboard.press("n"); pg.wait_for_timeout(300); s_n = ev(pg, "window.__lcv.state.selected")
        pg.keyboard.press("ArrowDown"); pg.wait_for_timeout(300); s_dn = ev(pg, "window.__lcv.state.selected")
        pg.keyboard.press("ArrowUp"); pg.wait_for_timeout(300); s_up = ev(pg, "window.__lcv.state.selected")
        pg.keyboard.press("p"); pg.wait_for_timeout(300); s_p = ev(pg, "window.__lcv.state.selected")
        order = ev(pg, "window.__lcv.displayRows().map(r=>r.id)")
        i0 = order.index(sel0)
        check("keyboard N/P and Up/Down step through lesions in table order", [s_n, s_dn, s_up, s_p] == [order[i0 + 1], order[i0 + 2], order[i0 + 1], order[i0]], f"{sel0}->{s_n},{s_dn},{s_up},{s_p}")
        pg.click("#nextL"); pg.click("#prevL"); pg.wait_for_timeout(200)
        check("prev/next buttons work", ev(pg, "window.__lcv.state.selected") == sel0)
        pg.click("#nextU"); pg.wait_for_timeout(300)
        check("next-unreviewed button moves selection", ev(pg, "window.__lcv.state.selected") != sel0)
        pg.keyboard.press("[" ); pg.wait_for_timeout(300); t_lo = ev(pg, "window.__lcv.state.thr")
        pg.keyboard.press("]"); pg.keyboard.press("]"); pg.wait_for_timeout(400); t_hi = ev(pg, "window.__lcv.state.thr")
        pg.keyboard.press("["); pg.wait_for_timeout(300)
        check("[ / ] adjust the AI threshold in 0.05 steps", abs(t_lo - 0.45) < 1e-6 and abs(t_hi - 0.55) < 1e-6, f"{t_lo} {t_hi}")
        pg.keyboard.press("?"); pg.wait_for_timeout(300)
        vis = pg.locator("#help").is_visible(); shot(pg, "09_help_shortcuts.png")
        pg.keyboard.press("Escape"); pg.wait_for_timeout(200)
        check("'?' opens shortcut help, Esc closes it", vis and not pg.locator("#help").is_visible())
        check_help_focus(pg)
        check_help_without_show_modal(b)
        for k, mname in (("2", "overlay"), ("3", "flicker"), ("4", "swipe"), ("5", "3d"), ("1", "side")):
            pg.keyboard.press(k); pg.wait_for_timeout(500)
            if k != "5": pass
            if ev(pg, "window.__lcv.state.mode") != mname: check(f"key {k} -> mode {mname}", False); break
        else:
            check("keys 1-5 switch modes (side/overlay/flicker/swipe/3D)", True)
        pg.wait_for_timeout(600)

        # ---- 6. table click -> jump (focus zoom keeps lesion centred)
        pg.click('#tbl tbody tr[data-id="L05"]'); pg.wait_for_timeout(1200)
        res = ev(pg, """()=>{const l=window.__lcv;const nv=l.nvB;const mm=nv.frac2mm(nv.scene.crosshairPos);
          const r=l.rowsAll.find(x=>x.id==='L05');return {mm:[mm[0],mm[1],mm[2]],want:r.centroid_mm,mmA:Array.from(l.nvA.frac2mm(l.nvA.scene.crosshairPos)).slice(0,3)}}""")
        dB = np.linalg.norm(np.array(res["mm"]) - np.array(res["want"])); dA = np.linalg.norm(np.array(res["mmA"]) - np.array(res["want"]))
        check("table click moves crosshair to lesion centroid (both panes)", dB < 1.6 and dA < 1.6, f"dist_B={dB:.2f}mm dist_A={dA:.2f}mm")
        stwrap = stats(pg.locator("#cvB").screenshot())
        check("highlight (yellow) pixels visible after selecting L05", near(stwrap["arr"], (255, 230, 109), 90) > 10)
        shot(pg, "05_table_click_jump_L05.png")
        pg.click("#zoomReset"); pg.wait_for_timeout(700)
        zr = ev(pg, "window.__lcv.nvB.scene.pan2Dxyzmm[3]"); shot(pg, "05b_zoom_reset_1x.png")
        pg.click("#zoomBtn"); pg.wait_for_timeout(900); zo = ev(pg, "window.__lcv.nvB.scene.pan2Dxyzmm[3]")
        check("focus-zoom reset (1x) and re-enable (2x)", zr == 1 and abs(zo - 2) < 1e-6, f"reset={zr} on={zo}")

        # ---- 7. flicker
        pg.click('#modes [data-mode="flicker"]'); pg.wait_for_timeout(500)
        seen = ev(pg, """()=>new Promise(r=>{const s=new Set();const t=setInterval(()=>s.add(document.querySelector('#paneB').style.visibility),40);
          setTimeout(()=>{clearInterval(t);r([...s])},1500)})""")
        check("flicker alternates t0/t1 (pane visibility toggles)", "hidden" in seen and "visible" in seen, str(seen))
        check_flicker_pause(pg)
        pg.click("#flickPlay")
        frames = []
        for ph in (0, 1):
            pg.evaluate(f"window.__lcv.showFrame({ph})"); pg.wait_for_timeout(300)
            frames.append(Image.open(io.BytesIO(pg.locator("#stageWrap").screenshot())).convert("RGB"))
        for fr, tg in zip(frames, ("t0", "t1")):
            fa = np.asarray(fr).astype(float).mean(2); check(f"flicker frame {tg} non-blank", (fa > 25).mean() > 0.1 and fa.std() > 8, f"nonblack={(fa > 25).mean():.3f}")
        diff = np.abs(np.asarray(frames[0]).astype(int) - np.asarray(frames[1]).astype(int)).sum(2)
        check("flicker frames differ (lesion change visible)", (diff > 40).sum() > 50, f"differing px={(diff > 40).sum()}")
        frames[0].save(os.path.join(OUT, "03a_flicker_frame_t0.png")); frames[1].save(os.path.join(OUT, "03b_flicker_frame_t1.png"))
        pg.evaluate("window.__lcv.showFrame(0)"); pg.wait_for_timeout(300); shot(pg, "03_flicker_mode.png")
        pg.click("#flickPlay")

        # ---- 8. swipe: crosshair must be one unbroken line through the divider (UX #3)
        pg.click('#modes [data-mode="swipe"]'); pg.wait_for_timeout(800)
        pg.evaluate("document.querySelector('#swipePos').value=30;document.querySelector('#swipePos').dispatchEvent(new Event('input'))"); pg.wait_for_timeout(700)
        clip = ev(pg, "getComputedStyle(document.querySelector('#paneB')).clipPath")
        xh = [q for q in ev(pg, "window.__lcv.xhairInfo()") if q["pane"] == "#cvB"][0]
        wr = pg.locator("#stageWrap").bounding_box()
        img = np.asarray(Image.open(io.BytesIO(pg.locator("#stageWrap").screenshot())).convert("RGB")).astype(int)
        div = int(0.30 * wr["width"]); xi, yi = int(round(xh["x"])), int(round(xh["y"]))
        col = GREEN(img[int(xh["y0"]) + 3:int(xh["y1"]) - 3, xi - 1:xi + 2]).any(axis=1).mean()
        rowseg = [c for c in range(int(xh["x0"]) + 3, int(xh["x1"]) - 3) if abs(c - div) > 4]
        rowfrac = GREEN(img[yi - 1:yi + 2, rowseg]).any(axis=0).mean()
        left = GREEN(img[yi - 1:yi + 2, int(xh["x0"]) + 3:div - 4]).any(axis=0).mean(); right = GREEN(img[yi - 1:yi + 2, div + 5:int(xh["x1"]) - 3]).any(axis=0).mean()
        check("swipe: crosshair is continuous across the divider, left/right collinear (UX #3)", "inset" in clip and col > 0.95 and rowfrac > 0.95 and left > 0.95 and right > 0.95,
              f"vertical={col:.2f} horizontal={rowfrac:.2f} left={left:.2f} right={right:.2f} clip={clip}")
        canvas_check(pg, "#stageWrap", "swipe stage"); shot(pg, "04_swipe_mode.png")

        # ---- 9. overlay (subtraction), masked at the brain edge (UX #6)
        pg.click('#tbl tbody tr[data-id="L13"]'); pg.wait_for_timeout(500)
        pg.click('#modes [data-mode="overlay"]'); pg.wait_for_timeout(1500)
        leak = ev(pg, """()=>{const l=window.__lcv;const d=l.nvB.volumes[2].img,t0=l.nvA.volumes[0].img;let out=0,inn=0,strong=0;
            for(let i=0;i<d.length;i++){if(d[i]!==0){if(t0[i]===0)out++;else inn++;if(Math.abs(d[i])>=28)strong++}}return {out,inn,strong}}""")
        check("subtraction image has no signal outside the brain mask (edge artefacts removed)", leak["out"] < 1e-4 * leak["inn"] and leak["inn"] > 1000, str(leak))
        canvas_check(pg, "#cvB", "overlay t1 + diff"); shot(pg, "02_overlay_subtraction.png")

        # ---- 10. 3D with ID labels
        pg.click('#modes [data-mode="3d"]'); pg.wait_for_function("window.__lcv.nv3", timeout=30000); pg.wait_for_timeout(2500)
        s3 = canvas_check(pg, "#cv3", "3D render")
        n_col = sum(near(s3["arr"], c, 60) > 20 for c in TYPE_RGB.values())
        check("3D shows lesion meshes in >=3 change-type colours", n_col >= 3, f"{n_col} colours")
        ovpx = ev(pg, "(()=>{const c=document.querySelector('#ov');const d=c.getContext('2d').getImageData(0,0,c.width,c.height).data;let n=0;for(let i=3;i<d.length;i+=4)if(d[i]>0)n++;return n})()")
        check("3D view draws lesion ID labels", ovpx > 1500, f"overlay px={ovpx}")
        shot(pg, "06_3d_render.png")
        pg.click('#tpSeg [data-t="t1"]'); pg.wait_for_timeout(800)
        pg.evaluate("window.__lcv.nv3.setRenderAzimuthElevation(120,20)"); pg.wait_for_timeout(800)
        canvas_check(pg, "#cv3", "3D render (t1, rotated)"); shot(pg, "06b_3d_rotated_t1.png")
        pg.click('#tpSeg [data-t="both"]')

        # ---- 11. confidence threshold slider
        pg.click('#modes [data-mode="side"]'); pg.wait_for_timeout(800)
        pg.click('#tbl tbody tr[data-id="L01"]'); pg.wait_for_timeout(900)
        counts = {}
        for v in (0.2, 0.5, 0.9):
            set_thr(pg, v); counts[v] = pg.inner_text("#thrSummary")
            counts[f"px{v}"] = label_px(stats(pg.locator("#cvB").screenshot())["arr"])
            if v == 0.9: shot(pg, "07_confidence_threshold_0.90.png")
            if v == 0.2: shot(pg, "07a_confidence_threshold_0.20.png")
        check("threshold changes table summary", counts[0.2] != counts[0.9], f"{counts[0.2]} || {counts[0.9]}")
        pg.evaluate("window.__lcv.setView('multi')"); pg.wait_for_timeout(700)
        multi_ok = canvas_check(pg, "#cvA", "multiplanar view"); shot(pg, "01b_multiplanar.png")
        pg.evaluate("window.__lcv.setView('axial')"); pg.wait_for_timeout(500)
        set_thr(pg, 0.5); shot(pg, "07b_confidence_threshold_0.50.png")
        check("lower threshold displays more AI overlay pixels", counts["px0.2"] > counts["px0.9"], f"px@0.2={counts['px0.2']} px@0.9={counts['px0.9']}")

        # ---- 12. inline correction + auto-next + feedback export (UX #5)
        pg.click('#chips [data-f="all"]') if pg.locator('#chips [data-f="all"].on').count() == 0 else None
        pg.click('#tbl tbody tr[data-id="L14"]'); pg.wait_for_timeout(500)
        pg.keyboard.press("d"); pg.wait_for_timeout(500)
        corr_vis = pg.locator("tr.corr").is_visible(); tab_ok = pg.locator("#tabTable").is_visible()
        btn = pg.locator('#tbl tbody tr[data-id="L14"] .rv .d').bounding_box()
        pg.click('tr.corr label.rt:has-text("Enlarged")'); pg.fill("tr.corr input.sc", "AI called this stable; clear interval growth.")
        shot(pg, "08b_inline_correction.png")
        before = ev(pg, "window.__lcv.state.selected")
        pg.press("tr.corr input.sc", "Enter"); pg.wait_for_timeout(600)
        after = ev(pg, "window.__lcv.state.selected"); v14 = ev(pg, "window.__lcv.state.verdicts.L14")
        check("✗/D opens inline correction in the table (no tab switch); buttons >=28px", corr_vis and tab_ok and btn["width"] >= 28 and btn["height"] >= 26, f"btn={btn['width']:.0f}x{btn['height']:.0f}")
        check("correction stores type + comment and auto-jumps to next unreviewed", v14 and v14["verdict"] == "disagree" and v14["reader_type"] == "enlarged" and "interval" in v14["comment"] and after != before and not ev(pg, "!!window.__lcv.state.verdicts[window.__lcv.state.selected]"), f"{before} -> {after}")
        cur = ev(pg, "window.__lcv.state.selected"); pg.keyboard.press("a"); pg.wait_for_timeout(500)
        nxt = ev(pg, "window.__lcv.state.selected"); va = ev(pg, f"window.__lcv.state.verdicts['{cur}']")
        check("A = agree and auto-advances to next unreviewed", va and va["verdict"] == "agree" and nxt != cur, f"{cur} -> {nxt}")
        pg.click('#tbl tbody tr[data-id="FP1"] .rv .d'); pg.wait_for_timeout(400)
        pg.click('tr.corr label.rt:has-text("Not a lesion")'); pg.click("tr.corr button.done"); pg.wait_for_timeout(500)
        pg.click('#tbl tbody tr[data-id="L08"] .rv .d'); pg.wait_for_timeout(400); pg.click("tr.corr button.done"); pg.wait_for_timeout(500)
        nrev = ev(pg, "Object.values(window.__lcv.state.verdicts).filter(v=>v.verdict).length")
        pg.click('.tabs [data-tab="fb"]'); pg.fill("#readerId", "R01-demo")
        # missed marks: armed click + button; numbered labels drawn on the image (secondary)
        pg.click('.tabs [data-tab="table"]'); pg.click('#tbl tbody tr[data-id="L06"]'); pg.wait_for_timeout(600)
        pg.click('.tabs [data-tab="fb"]')
        pg.click("#armMiss"); box = pg.locator("#cvB").bounding_box()
        pg.mouse.click(box["x"] + box["width"] * 0.42, box["y"] + box["height"] * 0.45); pg.wait_for_timeout(500)
        pg.click("#addHere"); pg.wait_for_timeout(300)
        pg.fill("#missList .m input", "possible missed juxtacortical lesion")
        pg.fill("#overall", "Synthetic demo review: overall AI performance acceptable.")
        pg.click('#missList .m .c >> nth=0'); pg.wait_for_timeout(900)
        nmiss = ev(pg, "window.__lcv.state.missed.length")
        mag = ev(pg, "(()=>{const c=document.querySelector('#ov');const d=c.getContext('2d').getImageData(0,0,c.width,c.height).data;let n=0;for(let i=0;i<d.length;i+=4)if(d[i+3]>200&&d[i]>200&&d[i+1]<120&&d[i+2]>180)n++;return n})()")
        check("missed-lesion marks added (click + button) and numbered (M#) on the image", nmiss == 2 and mag > 20, f"n={nmiss} label px={mag}")
        shot(pg, "08_feedback_panel.png")
        with pg.expect_download() as dl: pg.click("#exportBtn")
        path = os.path.join(ROOT, "examples", "feedback_example.json"); os.makedirs(os.path.dirname(path), exist_ok=True)
        dl.value.save_as(path); fb = json.load(open(path))
        check("export JSON schema/fields", fb["schema"] == "lesion-change-feedback/1.0" and fb["reader"]["id"] == "R01-demo" and fb["reader"]["reading_time_s"] > 0
              and len(fb["missed_lesions"]) == 2 and sum(f["verdict"] != "unreviewed" for f in fb["lesion_feedback"]) == nrev and nrev == 4,
              f"reading_time_s={fb['reader']['reading_time_s']} reviewed={nrev}")
        pg2 = open_viewer(ctx)
        pg2.click('.tabs [data-tab="fb"]'); pg2.set_input_files("#importFile", path); pg2.wait_for_timeout(1200)
        st = pg2.evaluate("({v:Object.keys(window.__lcv.state.verdicts).length,m:window.__lcv.state.missed.length,rid:document.querySelector('#readerId').value})")
        check("import restores verdicts/marks/reader", st["v"] == nrev and st["m"] == 2 and st["rid"] == "R01-demo", str(st))
        pg2.close()

        # ---- 13. index.html (external assets) must also work from file://
        pg3 = open_viewer(ctx, os.path.join(ROOT, "index.html"))
        s = stats(pg3.locator("#cvB").screenshot())
        check("index.html (non-standalone) renders canvas", s["nonblack"] > 0.04 and s["std"] > 8, f"nonblack={s['nonblack']:.3f}")
        pg3.close()
        ctx.close()

        # ---- 14. hero images (1920x1080, side-by-side + outline + focus on the enlarged lesion): EN (also 00_hero.png) and DE
        for lg, names in (("en", ("00_hero.png", "00_hero_en.png")), ("de", ("00_hero_de.png",))):
            cx = b.new_context(viewport={"width": 1920, "height": 1080})
            ph = open_viewer(cx, query=f"?lang={lg}")
            ph.evaluate("window.__lcv.state.zoom = 1.5; window.__lcv.applyFocus()"); ph.wait_for_timeout(1500)  # a little wider than 2x so brain context stays visible
            for n in names: ph.screenshot(path=os.path.join(OUT, n)); print("saved", n)
            hs = stats(open(os.path.join(OUT, names[0]), "rb").read())
            check(f"hero image ({lg}) rendered (non-blank, lesion colours present)", hs["nonblack"] > 0.15 and label_px(hs["arr"]) > 300, f"nonblack={hs['nonblack']:.2f} label px={label_px(hs['arr'])}")
            ph.close(); cx.close()

        # ---- 15. language switching (fresh context -> empty localStorage)
        lctx = b.new_context(viewport={"width": 1680, "height": 960})
        VIS = """()=>{const c=document.body.cloneNode(true);c.querySelector('#langSw').remove();c.querySelectorAll('script,style,#loading').forEach(e=>e.remove());
            let t=c.textContent;c.querySelectorAll('[title],[placeholder]').forEach(e=>{t+=' '+(e.getAttribute('title')||'')+' '+(e.getAttribute('placeholder')||'')});return t}"""
        CJK = lambda x: __import__("re").search(r"[\u3400-\u9fff\uff00-\uffef\u3000-\u303f]", x)
        banner = lambda q: q.inner_text("#banner")

        def banner_matches(q, lang):
            expected = q.evaluate("(lang) => window.__lcv.i18n.DICTS[lang]['banner.main']", lang)
            return q.inner_text('#banner [data-i18n="banner.main"]') == expected

        q = open_viewer(lctx)
        check("lang EN default: banner, no CJK outside switcher, <html lang>=en", banner_matches(q, "en") and not CJK(q.evaluate(VIS)) and q.evaluate("document.documentElement.lang").startswith("en")
              and "Baseline" in q.inner_text("#tagA") and q.evaluate("localStorage.getItem('lcv-lang')") is None, banner(q))
        check("EN: switcher highlights EN, title in English", q.locator('#langSw [data-lang="en"].on').count() == 1 and "Lesion Change Viewer" in q.title(), q.title())
        q.close()
        q = open_viewer(lctx, query="?lang=de")
        vis = q.evaluate(VIS)
        check("?lang=de: German banner, Ausgangsuntersuchung/Verlaufskontrolle, no CJK, <html lang>=de, stored", banner_matches(q, "de")
              and ("Ausgangsuntersuchung" in q.inner_text("#tagA") or "Verlaufskontrolle" in q.inner_text("#tagB")) and not CJK(vis)
              and q.evaluate("document.documentElement.lang").startswith("de") and q.evaluate("localStorage.getItem('lcv-lang')") == "de" and "SYNTHETISCHE DEMO" in q.inner_text("#wm") and "Läsionsveränderungen" in q.title(), banner(q))
        de_rows = q.inner_text("#tbl tbody")
        check("DE table/regions/AI-call translated (no English leftovers)", "periventrikulär" in q.evaluate("[...document.querySelectorAll('#tbl td[title]')].map(e=>e.title).join('|')") and ("nicht erkannt" in de_rows or "beurteilt" in de_rows) and "Missed" not in de_rows, de_rows[:80].replace("\n", " "))
        q.close()
        q = open_viewer(lctx, query="?lang=zh-CN")
        bz = banner(q)
        check("?lang=zh-CN: Chinese banner (合成演示 + 不能用于临床), <html lang> zh", "合成演示" in bz and ("不能用于临床" in bz or "非临床" in bz) and "zh" in q.evaluate("document.documentElement.lang") and "合成演示" in q.inner_text("#wm"), bz)
        # click switcher zh -> en -> de -> zh -> en
        seq = []
        for lg in ("en", "de", "zh", "en"):
            q.click(f'#langSw [data-lang="{lg}"]'); q.wait_for_timeout(500)
            seq.append((lg, banner(q)[:24], q.evaluate("document.documentElement.lang"), q.evaluate("localStorage.getItem('lcv-lang')"), q.locator(f'#langSw [data-lang="{lg}"].on').count()))
        ok = (seq[0][1].startswith("Synthetic demo") and seq[1][1].startswith("Synthetische Demo") and seq[2][1].startswith("合成演示") and seq[3][1].startswith("Synthetic demo")
              and [x[3] for x in seq] == ["en", "de", "zh", "en"] and all(x[4] == 1 for x in seq))
        check("switcher click cycles EN/DE/中文 and updates banner, html lang, localStorage, highlight", ok, str(seq))
        q.close()
        # localStorage / precedence / invalid values
        q = open_viewer(lctx); q.evaluate("localStorage.setItem('lcv-lang','de')"); q.close()
        q = open_viewer(lctx); ls_de = q.evaluate("document.documentElement.lang"); b1 = banner(q); q.close()
        q = open_viewer(lctx, query="?lang=fr"); inv = q.evaluate("[document.documentElement.lang, localStorage.getItem('lcv-lang')]"); q.close()
        q = open_viewer(lctx, query="?lang=en-US"); pre = q.evaluate("[document.documentElement.lang, localStorage.getItem('lcv-lang')]"); b2 = banner(q); q.close()
        check("localStorage lcv-lang=de -> German without params; ?lang=fr ignored; ?lang=en-US overrides storage", ls_de.startswith("de") and "Synthetische" in b1 and inv == ["de", "de"] and pre[0] == "en" and pre[1] == "en" and b2.startswith("Synthetic demo"), f"{ls_de} {inv} {pre}")
        # key-set parity + no fallback warnings + no raw keys in the DOM (all 3 languages, dynamic parts included)
        q = open_viewer(lctx, query="?lang=en")
        keys = q.evaluate("Object.fromEntries(Object.entries(window.__lcv.i18n.DICTS).map(([l,d])=>[l,Object.keys(d).sort()]))")
        same = keys["en"] == keys["de"] == keys["zh"]
        check("en/de/zh dictionaries have identical key sets", same, f"en={len(keys['en'])} de={len(keys['de'])} zh={len(keys['zh'])}; diff={sorted(set(keys['en']) ^ set(keys['de']) | set(keys['en']) ^ set(keys['zh']))[:5]}")
        raw = q.evaluate("""()=>{const L=window.__lcv.i18n,out=[];for(const lg of ['de','zh','en']){L.setLang(lg);window.__lcv.select('FP1');
            const cl=document.body.cloneNode(true);cl.querySelectorAll('script,style').forEach(e=>e.remove());const t=cl.textContent+' '+[...document.querySelectorAll('[title],[placeholder]')].map(e=>e.title+e.placeholder).join(' ');
            for(const k of Object.keys(L.DICTS.en)) if(t.includes(k)) out.push(lg+':'+k)}return {raw:out,warn:L.warnings.length}}""")
        check("no raw i18n keys visible and no fallback warnings", not raw["raw"] and raw["warn"] == 0, str(raw))
        warn_msgs = [t for ty, t in log if "[i18n]" in t]
        check("no [i18n] console warnings", not warn_msgs, "; ".join(warn_msgs[:3]))
        # feedback JSON must stay English whatever the UI language
        fbj = q.evaluate("""()=>{const L=window.__lcv;L.i18n.setLang('de');L.select('L14');L.state.verdicts.L14={verdict:'disagree',reader_type:'enlarged',comment:'x'};const f=L.buildFeedback();
            return {schema:f.schema,keys:Object.keys(f),v:f.lesion_feedback.find(r=>r.lesion_id==='L14')}}""")
        check("feedback JSON keeps English schema/enums when UI is German", fbj["schema"] == "lesion-change-feedback/1.0" and fbj["v"]["verdict"] == "disagree" and fbj["v"]["reader_type"] == "enlarged" and fbj["v"]["reference_type"] in TYPE_RGB and "lesion_feedback" in fbj["keys"], str(fbj["v"]["reference_type"]))
        q.evaluate("window.__lcv.i18n.setLang('en')")
        q.close(); lctx.close()

        errs = [l for l in log if l[0] in ("error", "pageerror")]
        check("no console errors / page errors", not errs, "; ".join(t[:120] for _, t in errs[:5]))
        warns = [l for l in log if l[0] == "warning"]
        b.close()
    rep = dict(page=os.path.relpath(PAGE, ROOT), checks=checks, console_error_count=len(errs), console_warning_count=len(warns),
               console_warnings_sample=[t[:160] for _, t in warns[:5]], all_ok=all(c["ok"] for c in checks))
    json.dump(rep, open(os.path.join(OUT, "verification.json"), "w"), indent=1, ensure_ascii=False)
    print("ALL OK" if rep["all_ok"] else "SOME CHECKS FAILED")
    return 0 if rep["all_ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
