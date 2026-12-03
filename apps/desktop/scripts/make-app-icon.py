"""Generate Pier's app icons. See docs/branding.md for the regeneration command."""

import io
import math
import shutil
import subprocess
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[3]
LOGO = ROOT / "assets/brand/Pier-logo-1024.png"
MOBILE = ROOT / "apps/mobile/assets"
DESKTOP = ROOT / "apps/desktop"
ICONS = DESKTOP / "src-tauri/icons"
SIZE = 1024
# The logo spans 70% of an icon's width, like the artwork of WeChat's and Chrome's icons.
LOGO_WIDTH = 0.70
# Android's guaranteed safe area is the central 66/108 circle; a hair inside it for antialiasing.
ANDROID_SAFE_RADIUS = 0.302

# The favicons and the in-app Logo keep the earlier mark from pier.svg (`--web`).
WEB_SOURCE = ROOT / "assets/brand/pier.svg"
SVG_NS = "http://www.w3.org/2000/svg"
# The navigation rail's light theme --logo-* colors (apps/desktop/src/styles/tokens.css).
SIDEBAR_COLORS = {"#ffffff": "#294775", "#dcf4f7": "#183047", "#a2f4e6": "#1fa392", "#4edcc5": "#0e7368"}
# The square of the 1024px canvas the desktop Logo component crops to (components/Icons.tsx).
MARK_BOX = "234 241 560 560"


def logo():
    image = Image.open(LOGO).convert("RGBA")
    return image.crop(image.getchannel("A").getbbox())


def centered(mark, size, width):
    height = round(mark.height * width / mark.width)
    canvas = Image.new("RGBA", (size, size))
    canvas.alpha_composite(mark.resize((width, height), Image.Resampling.LANCZOS), ((size - width) // 2, (size - height) // 2))
    return canvas


def masked(image, mask_shape, inset=0):
    """`image` shrunk `inset` px in from each edge of its canvas and clipped to `mask_shape`."""
    scale = 4
    size = image.width
    edge = (size - inset * 2) * scale
    mask = Image.new("L", (edge, edge), 0)
    mask_shape(ImageDraw.Draw(mask), edge)
    image = image.resize((edge, edge), Image.Resampling.LANCZOS)
    image.putalpha(mask)
    canvas = Image.new("RGBA", (size * scale, size * scale))
    canvas.alpha_composite(image, (inset * scale, inset * scale))
    return canvas.resize((size, size), Image.Resampling.LANCZOS)


def continuous_corners(draw, edge):
    radius = edge / 2
    points = []
    for i in range(4000):
        angle = 2 * math.pi * i / 4000
        cos, sin = math.cos(angle), math.sin(angle)
        points.append((
            radius + radius * math.copysign(abs(cos) ** (2 / 5), cos),
            radius + radius * math.copysign(abs(sin) ** (2 / 5), sin),
        ))
    draw.polygon(points, fill=255)


def rounded_corners(draw, edge):
    draw.rounded_rectangle((0, 0, edge - 1, edge - 1), radius=edge * 0.22, fill=255)


def android_layer(mark, size):
    """The logo as large as it can be with every pixel inside the safe circle."""
    alpha = mark.getchannel("A").load()
    cx, cy = mark.width / 2, mark.height / 2
    reach = max(
        math.hypot(x + 0.5 - cx, y + 0.5 - cy)
        for y in range(mark.height)
        for x in range(mark.width)
        if alpha[x, y]
    )
    # One pixel of margin for the resampling filter's spread.
    width = math.floor(mark.width * (ANDROID_SAFE_RADIUS * size - 1) / reach)
    return centered(mark, size, width)


def app_icons():
    mark = logo()
    # The logo on a full white square: iOS's source (it owns the launcher mask and allows no alpha),
    # and the art every tile below is cut from.
    art = Image.new("RGBA", (SIZE, SIZE), "white")
    art.alpha_composite(centered(mark, SIZE, round(SIZE * LOGO_WIDTH)))
    art.convert("RGB").save(MOBILE / "icon.png")
    masked(art, continuous_corners, inset=44).save(MOBILE / "splash-icon.png")

    Image.new("RGB", (512, 512), "white").save(MOBILE / "android-icon-background.png")
    android_layer(mark, 512).save(MOBILE / "android-icon-foreground.png")
    themed = android_layer(mark, 432)
    white = Image.new("RGBA", themed.size, "white")
    white.putalpha(themed.getchannel("A"))
    white.save(MOBILE / "android-icon-monochrome.png")

    # Windows and Linux: a tile filling the canvas, the size other apps' icons have there.
    masked(art, rounded_corners).save(DESKTOP / "src-tauri/app-icon.png")
    bun = shutil.which("bun")
    if not bun:
        sys.exit("bun is needed to run the Tauri CLI")
    subprocess.run([bun, "run", "tauri", "icon", "src-tauri/app-icon.png", "--output", "src-tauri/icons"], cwd=DESKTOP, check=True)
    # Expo builds the phone apps from apps/mobile/assets.
    shutil.rmtree(ICONS / "android", ignore_errors=True)
    shutil.rmtree(ICONS / "ios", ignore_errors=True)
    # macOS: continuous corners on Apple's 824px grid of the 1024px canvas, like other Mac apps.
    masked(art, continuous_corners, inset=100).save(ICONS / "icon.icns")
    print(f"Generated the desktop, macOS, iOS, Android, and splash icons from {LOGO.relative_to(ROOT)}")


def web_icons():
    import cairosvg

    ET.register_namespace("", SVG_NS)
    svg = ET.fromstring(WEB_SOURCE.read_bytes())
    for child in list(svg):
        if child.get("id") == "background":
            svg.remove(child)
    for stop in svg.iter(f"{{{SVG_NS}}}stop"):
        stop.set("stop-color", SIDEBAR_COLORS.get(stop.get("stop-color"), stop.get("stop-color")))
    # The browser tabs use the bare mark, cropped as the navigation rail shows it.
    svg.set("viewBox", MARK_BOX)
    bare = ET.tostring(svg)
    for size, path in ((48, MOBILE / "favicon.png"), (64, DESKTOP / "public/favicon.png")):
        # Supersampling keeps rounded strokes clean in favicon sizes.
        png = cairosvg.svg2png(bytestring=bare, output_width=size * 2, output_height=size * 2)
        Image.open(io.BytesIO(png)).convert("RGBA").resize((size, size), Image.Resampling.LANCZOS).save(path)
    (DESKTOP / "public/logo.svg").write_bytes(WEB_SOURCE.read_bytes())
    print(f"Generated the favicons from {WEB_SOURCE.relative_to(ROOT)}")


if __name__ == "__main__":
    web_icons() if "--web" in sys.argv[1:] else app_icons()
