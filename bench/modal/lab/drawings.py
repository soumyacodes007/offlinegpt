"""#22 engineering drawings: read a drawing's dimensions three ways.

No public set of DXF drawings with known dimensions exists, so the lab draws its own: seeded plates
with holes, dimensioned with ezdxf as a CAD tool would, and rendered to a 2048-pixel PNG. Every value
on the sheet is known, so each method is graded on finding exactly those values:
  dxf     parse the DIMENSION entities (the CPU tool)
  image   the whole sheet to the model at once
  tiles   the sheet cut into four overlapping tiles, each to the model, answers merged
Bigger plates print the same 2.5 mm text smaller on the sheet, so sheets are sliced by size.
"""

from __future__ import annotations

import io
import random
import re
from dataclasses import dataclass

SHEET_PIXELS = 2048
TILE_OVERLAP = 0.1
LARGE_PLATE_MM = 250
TOLERANCE = 0.01
# A millimetre drawing style: ezdxf's own "EZDXF" style assumes metres (0.25-unit text, values x100).
MM_STYLE = {"dimtxt": 3.5, "dimasz": 2.5, "dimlfac": 1, "dimdec": 0, "dimexo": 1.5, "dimexe": 2, "dimgap": 1}
PROMPT = ("This is a mechanical drawing of a plate with holes. List every dimension value printed on it "
          "(overall sizes, hole positions and hole diameters): numbers only, one per line, no units.")
TILE_PROMPT = ("This is one part of a mechanical drawing. List every dimension value printed in this part "
               "that you can read in full: numbers only, one per line, no units.")


@dataclass(frozen=True)
class Drawing:
    id: str
    dxf: str
    png: bytes
    values: frozenset[float]
    large: bool


def make(seed: int) -> Drawing:
    import ezdxf

    rng = random.Random(seed)
    doc = ezdxf.new("R2010", setup=True)
    msp = doc.modelspace()
    width, height = rng.randrange(80, 401, 5), rng.randrange(60, 301, 5)
    msp.add_lwpolyline([(0, 0), (width, 0), (width, height), (0, height)], close=True)
    msp.add_linear_dim(base=(0, -15), p1=(0, 0), p2=(width, 0), dimstyle="EZDXF", override=MM_STYLE).render()
    msp.add_linear_dim(base=(-15, 0), p1=(0, 0), p2=(0, height), angle=90, dimstyle="EZDXF", override=MM_STYLE).render()
    values = {float(width), float(height)}
    # Holes on a coarse grid so they never overlap; each gets its x and y from the plate's corner and a diameter.
    columns, rows = max(1, width // 40), max(1, height // 40)
    cells = rng.sample([(column, row) for column in range(columns) for row in range(rows)], k=min(rng.randint(1, 4), columns * rows))
    for index, (column, row) in enumerate(cells):
        x, y = 20 + column * 40, 20 + row * 40
        diameter = rng.randrange(6, 19, 2)
        msp.add_circle((x, y), diameter / 2)
        msp.add_diameter_dim(center=(x, y), radius=diameter / 2, angle=45, dimstyle="EZDXF", override=MM_STYLE).render()
        msp.add_linear_dim(base=(0, height + 12 * (index + 1)), p1=(0, height), p2=(x, y), dimstyle="EZDXF", override=MM_STYLE).render()
        msp.add_linear_dim(base=(width + 12 * (index + 1), 0), p1=(width, 0), p2=(x, y), angle=90, dimstyle="EZDXF", override=MM_STYLE).render()
        values |= {float(x), float(y), float(diameter)}
    text = io.StringIO()
    doc.write(text)
    return Drawing(f"plate-{seed}", text.getvalue(), _render(doc), frozenset(values), max(width, height) >= LARGE_PLATE_MM)


def _render(doc: object) -> bytes:
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    from ezdxf.addons.drawing import Frontend, RenderContext
    from ezdxf.addons.drawing.config import BackgroundPolicy, ColorPolicy, Configuration
    from ezdxf.addons.drawing.matplotlib import MatplotlibBackend

    figure = plt.figure(figsize=(8, 8))
    axes = figure.add_axes((0, 0, 1, 1))
    config = Configuration(background_policy=BackgroundPolicy.WHITE, color_policy=ColorPolicy.BLACK)
    Frontend(RenderContext(doc), MatplotlibBackend(axes), config=config).draw_layout(doc.modelspace(), finalize=True)
    buffer = io.BytesIO()
    figure.savefig(buffer, format="png", dpi=SHEET_PIXELS / 8, facecolor="white")
    plt.close(figure)
    return buffer.getvalue()


def tiles(png: bytes) -> list[bytes]:
    from PIL import Image

    image = Image.open(io.BytesIO(png))
    width, height = image.size
    step_x, step_y = width // 2, height // 2
    pad_x, pad_y = int(width * TILE_OVERLAP), int(height * TILE_OVERLAP)
    out = []
    for left, top in ((0, 0), (step_x, 0), (0, step_y), (step_x, step_y)):
        box = (max(0, left - pad_x), max(0, top - pad_y), min(width, left + step_x + pad_x), min(height, top + step_y + pad_y))
        buffer = io.BytesIO()
        image.crop(box).save(buffer, format="PNG")
        out.append(buffer.getvalue())
    return out


def parse_dxf(dxf: str) -> str:
    """The CPU tool: every DIMENSION entity's measurement, one per line."""
    import ezdxf

    doc = ezdxf.read(io.StringIO(dxf))
    return "\n".join(f"{dimension.get_measurement():g}" for dimension in doc.modelspace().query("DIMENSION"))


def numbers(text: str) -> set[float]:
    return {float(match) for match in re.findall(r"\d+(?:\.\d+)?", text)}


def grade(drawing: Drawing, answer: str) -> dict[str, float | bool]:
    said = numbers(answer)
    found = {value for value in drawing.values if any(abs(value - number) <= TOLERANCE for number in said)}
    right = {number for number in said if any(abs(value - number) <= TOLERANCE for value in drawing.values)}
    return {"recall": len(found) / len(drawing.values), "precision": len(right) / len(said) if said else 0.0,
            "all_found": len(found) == len(drawing.values) and len(right) == len(said)}
