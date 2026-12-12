"""Chromium layout check: python tests/local_dialog_layout.py [screenshot-directory]."""

import sys
from pathlib import Path

from playwright.sync_api import sync_playwright


PAGE = Path(__file__).resolve().parents[1] / "viewer_standalone.html"
LANGUAGES = ("en", "de", "zh")
ARGS = ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"]


def check_layout(browser, width, height, languages, screenshots):
    page = browser.new_page(
        viewport={"width": width, "height": height},
        is_mobile=width == 390,
        device_scale_factor=1,
    )
    failures = []
    try:
        page.goto(PAGE.as_uri())
        page.wait_for_function("window.__lcv?.ready", timeout=120000)
        dialog = page.locator("#localDlg")
        for lang in languages:
            language = page.locator(f'#langSw button[data-lang="{lang}"]')
            language.click()
            assert language.get_attribute("aria-pressed") == "true"
            page.locator("#localBtn").click()
            dialog.wait_for()
            bounds = dialog.evaluate("""dialog => {
                const box = dialog.getBoundingClientRect();
                const css = getComputedStyle(dialog);
                const left = box.left + dialog.clientLeft + parseFloat(css.paddingLeft);
                const right = box.left + dialog.clientLeft + dialog.clientWidth - parseFloat(css.paddingRight);
                return {
                    viewport: [box.left, box.right, document.documentElement.clientWidth],
                    grid: Array.from(dialog.querySelectorAll('.loc-grid > *'), el => {
                        const rect = el.getBoundingClientRect();
                        const name = el.id || 'label[for=' + el.htmlFor + ']';
                        return [name, Math.max(left - rect.left, rect.right - right, 0), rect.right - box.right];
                    })
                };
            }""")
            issues = []
            left, right, viewport_width = bounds["viewport"]
            if left < 0 or right > viewport_width:
                issues.append(f"dialog [{left:.1f}, {right:.1f}] outside {viewport_width}px viewport")
            assert bounds["grid"], "expected local dialog fields"
            for name, content_overflow, right_overflow in bounds["grid"]:
                if content_overflow > 1:
                    issues.append(
                        f"{name} outside padded content by {content_overflow:.1f}px"
                        f" (right edge relative to dialog: {right_overflow:+.1f}px)"
                    )
            label = f"{width}px {lang.upper()}"
            print(f"FAIL {label}: {'; '.join(issues)}" if issues else f"PASS {label}: all fields fit")
            failures.extend(f"{label}: {issue}" for issue in issues)
            if screenshots:
                filename = screenshots / f"local-dialog-{width}-{lang}.png"
                if width == 390:
                    page.screenshot(path=filename, animations="disabled")
                else:
                    dialog.screenshot(path=filename, animations="disabled")
            page.locator("#localClose").click()
            dialog.wait_for(state="hidden")
    finally:
        page.context.close()
    return failures


def main():
    screenshots = Path(sys.argv[1]) if len(sys.argv) > 1 else None
    if screenshots:
        screenshots.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(args=ARGS)
        failures = check_layout(browser, 390, 844, LANGUAGES, screenshots)
        failures += check_layout(browser, 1440, 900, ("de",), screenshots)
        browser.close()
    if failures:
        sys.exit(1)


if __name__ == "__main__":
    main()
