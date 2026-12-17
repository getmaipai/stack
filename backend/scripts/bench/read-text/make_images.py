#!/usr/bin/env python3
"""Draw 30 stand-in pictures for the PERCEPT-05 text reader bench.

These are generated with PIL, not real photos: app screens (small text, dark
and light themes) and product labels, rotated up to 8 degrees with mild
perspective, blur and noise. Fixed random seed so runs are reproducible.

Usage: python make_images.py [output_dir]
Default output_dir is ~/scratch/maipai-weights/percept-read-text/images/
Writes one PNG per picture plus truth.json mapping filename to its lines.
"""

import json
import math
import random
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageEnhance, ImageFilter, ImageFont

SEED = 20240517
random.seed(SEED)

FONT_REGULAR = "/System/Library/Fonts/Supplemental/Arial.ttf"
FONT_BOLD = "/System/Library/Fonts/Supplemental/Arial Bold.ttf"


def font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont:
    return ImageFont.truetype(FONT_BOLD if bold else FONT_REGULAR, size)


# (language, kind, theme, background, foreground, accent_color, lines)
SCREENS = {
    "en": [
        ("light", (250, 250, 252), (24, 24, 28), (0, 96, 200), [
            "Settings",
            "Wi-Fi networks",
            "Connected: casa-de-marlow",
            "Signal strength: excellent",
            "Battery level: 82 percent",
            "Last sync: today at 09:41",
        ]),
        ("dark", (18, 20, 26), (232, 234, 240), (90, 170, 255), [
            "Messages",
            "Nova: dinner at eight?",
            "Sage: yes, bring the bread",
            "Marlow: I will be late again",
            "Unread conversations: 3",
            "Draft saved automatically",
        ]),
        ("light", (255, 255, 255), (30, 30, 34), (200, 40, 60), [
            "Weather forecast",
            "Today: sunny, high of 24 degrees",
            "Tonight: clear, low of 12 degrees",
            "Humidity: 41 percent",
            "Wind: northwest, 14 km/h",
            "Updated five minutes ago",
        ]),
        ("dark", (22, 24, 30), (226, 228, 236), (120, 220, 160), [
            "Reminders",
            "Water the plants tonight",
            "Call the dentist tomorrow",
            "Renew library card by Friday",
            "Shopping list: milk, eggs, rice",
            "Sync status: up to date",
        ]),
        ("light", (248, 249, 251), (26, 26, 30), (0, 128, 110), [
            "Maps navigation",
            "Head north on Alder Street",
            "Turn right at the second corner",
            "Arriving in 12 minutes",
            "Distance remaining: 4.6 km",
            "Traffic: light delays reported",
        ]),
    ],
    "es": [
        ("light", (252, 251, 248), (28, 28, 32), (190, 60, 40), [
            "Ajustes del teléfono",
            "Red Wi-Fi disponible",
            "Conectada: cafetería-del-barrio",
            "Intensidad de la señal: excelente",
            "Nivel de batería: 67 por ciento",
            "Última sincronización: hoy a las 09:41",
        ]),
        ("dark", (20, 22, 28), (230, 232, 238), (255, 190, 90), [
            "Mensajes",
            "Nova: ¿cena a las ocho?",
            "Sage: sí, trae el pan también",
            "Marlow: llegaré tarde otra vez",
            "Conversaciones sin leer: 3",
            "Borrador guardado automáticamente",
        ]),
        ("light", (255, 255, 255), (32, 32, 36), (30, 100, 190), [
            "Pronóstico del tiempo",
            "Hoy: soleado, máxima de 24 grados",
            "Esta noche: despejado, mínima de 12",
            "Humedad: 41 por ciento",
            "Viento: noroeste, 14 km/h",
            "Actualizado hace cinco minutos",
        ]),
        ("dark", (24, 26, 32), (228, 230, 238), (140, 230, 170), [
            "Recordatorios",
            "Regar las plantas esta noche",
            "Llamar al dentista mañana",
            "Renovar el carnet el viernes",
            "Lista: leche, huevos, arroz",
            "Estado: todo está actualizado",
        ]),
        ("light", (247, 248, 250), (26, 26, 30), (150, 50, 160), [
            "Navegación mapas",
            "Gira a la derecha en el semáforo",
            "Sigue recto dos calles más",
            "Llegada estimada: 12 minutos",
            "Distancia restante: 4,6 kilómetros",
            "Tráfico: retrasos leves reportados",
        ]),
    ],
    "pt_br": [
        ("light", (250, 250, 252), (26, 26, 30), (0, 130, 90), [
            "Configurações do telefone",
            "Rede Wi-Fi disponível",
            "Conectada: padaria-da-esquina",
            "Intensidade do sinal: excelente",
            "Nível da bateria: 74 por cento",
            "Última sincronização: hoje às 09:41",
        ]),
        ("dark", (19, 21, 27), (231, 233, 239), (255, 170, 80), [
            "Mensagens",
            "Nova: jantar às oito?",
            "Sage: sim, traga o pão também",
            "Marlow: vou chegar atrasado de novo",
            "Conversas não lidas: 3",
            "Rascunho salvo automaticamente",
        ]),
        ("light", (255, 255, 255), (30, 30, 34), (200, 50, 50), [
            "Previsão do tempo",
            "Hoje: ensolarado, máxima de 24 graus",
            "À noite: limpo, mínima de 12 graus",
            "Umidade: 41 por cento",
            "Vento: noroeste, 14 km/h",
            "Atualizado há cinco minutos",
        ]),
        ("dark", (23, 25, 31), (227, 229, 237), (130, 225, 165), [
            "Lembretes",
            "Regar as plantas à noite",
            "Ligar para o dentista amanhã",
            "Renovar a carteirinha na sexta",
            "Lista: leite, ovos, arroz",
            "Status: tudo atualizado",
        ]),
        ("light", (248, 249, 251), (27, 27, 31), (60, 90, 200), [
            "Navegação no mapa",
            "Siga em frente até o semáforo",
            "Vire à direita na segunda rua",
            "Chegada prevista: 12 minutos",
            "Distância restante: 4,6 quilômetros",
            "Trânsito: pequenos atrasos relatados",
        ]),
    ],
}

LABELS = {
    "en": [
        ("Oat Drink", ["Ingredients: oat base (91 percent),", "sunflower oil, salt,", "calcium, vitamins D and B12.", "Keep refrigerated after opening."]),
        ("Dark Roast Coffee", ["Whole bean, medium roast.", "Notes of cocoa and toasted almond.", "Roasted and packed by Nova Roasters.", "Best before: see lid."]),
        ("Sea Salt Crisps", ["Potatoes, sunflower oil, sea salt.", "Contains gluten? No.", "Net weight: 150 grams.", "Store in a cool dry place."]),
        ("Sparkling Lemonade", ["Carbonated water, lemon juice 12 percent,", "cane sugar, natural flavors.", "Chill before serving.", "Recycle the bottle."]),
        ("Almond Biscuits", ["Wheat flour, almonds 22 percent,", "butter, cane sugar, sea salt.", "A source of fiber.", "May contain traces of nuts."]),
    ],
    "es": [
        ("Bebida de Avena", ["Ingredientes: base de avena (91 por ciento),", "aceite de girasol, sal,", "calcio, vitaminas D y B12.", "Conservar refrigerado tras abrir."]),
        ("Café de Tueste Oscuro", ["Grano entero, tueste medio.", "Notas de cacao y almendra tostada.", "Tostado y envasado por Nova Tostadores.", "Consumir preferentemente antes: ver tapa."]),
        ("Patatas con Sal Marina", ["Patata, aceite de girasol, sal marina.", "Sin gluten. Peso neto: 150 gramos.", "Consérvese en lugar fresco y seco.", "Fabricado en España para example.com."]),
        ("Limón Refrescante", ["Agua carbonatada, zumo de limón 12 por ciento,", "azúcar de caña, sabores naturales.", "Servir bien frío.", "Recicla la botella, por favor."]),
        ("Galletas de Almendra", ["Harina de trigo, almendra 22 por ciento,", "mantequilla, azúcar, sal marina.", "Fuente de fibra alimentaria.", "Puede contener trazas de frutos secos."]),
    ],
    "pt_br": [
        ("Bebida de Aveia", ["Ingredientes: base de aveia (91 por cento),", "óleo de girasol, sal,", "cálcio, vitaminas D e B12.", "Manter refrigerado após abrir."]),
        ("Café de Torra Escura", ["Grão inteiro, torra média.", "Notas de cacau e amêndoa tostada.", "Torrado e embalado por Nova Torrefação.", "Consumir de preferência antes: ver tampa."]),
        ("Batatas com Sal Marinho", ["Batata, óleo de girasol, sal marinho.", "Sem glúten. Peso líquido: 150 gramas.", "Conservar em local fresco e seco.", "Produzido para example.com."]),
        ("Limonada Gaseificada", ["Água carbonatada, suco de limão 12 por cento,", "açúcar de cana, sabores naturais.", "Servir bem gelado.", "Recicle a garrafa, por favor."]),
        ("Biscoitos de Amêndoa", ["Farinha de trigo, amêndoa 22 por cento,", "manteiga, açúcar, sal marinho.", "Fonte de fibras alimentares.", "Pode conter traços de oleaginosas."]),
    ],
}


def draw_screen(theme_bg, fg, accent, lines, width=760):
    """Render an app screen with small text onto a fresh image."""
    line_h = 46
    pad = 44
    height = pad * 2 + line_h * len(lines) + 90
    img = Image.new("RGB", (width, height), theme_bg)
    d = ImageDraw.Draw(img)
    # fake status bar and header rule so it reads like an app screen
    d.rectangle([0, 0, width, 12], fill=tuple(min(255, c + 18) for c in theme_bg))
    d.text((pad, 26), "9:41", font=font(22), fill=fg)
    d.text((width - 110, 26), "100%", font=font(22), fill=fg)
    y = 70
    d.text((pad, y), lines[0], font=font(34, bold=True), fill=accent)
    y += 62
    for line in lines[1:]:
        d.text((pad, y), line, font=font(24), fill=fg)
        d.line([(pad, y + line_h - 8), (width - pad, y + line_h - 8)],
               fill=tuple(max(0, c - 22) for c in theme_bg), width=1)
        y += line_h
    return img


def draw_label(title, lines, width=820):
    """Render a product label panel with a title block and body text."""
    line_h = 40
    pad = 40
    height = pad * 2 + 70 + line_h * len(lines) + 40
    paper = (random.choice([(246, 242, 232), (250, 248, 244), (240, 244, 238)]))
    ink = (34, 32, 30)
    band = random.choice([(170, 60, 50), (40, 90, 150), (60, 120, 70)])
    img = Image.new("RGB", (width, height), paper)
    d = ImageDraw.Draw(img)
    d.rectangle([0, 0, width, 96], fill=band)
    d.text((pad, 24), title, font=font(40, bold=True), fill=(252, 250, 246))
    y = 126
    for i, line in enumerate(lines):
        d.text((pad, y), line, font=font(26 if i == 0 else 24, bold=(i == 0)), fill=ink)
        y += line_h
    # barcode-ish stripes so the label feels photographed
    x = pad
    rng = random.Random(hash(title) & 0xFFFF)
    while x < width - pad - 10:
        w = rng.choice([2, 3, 5])
        d.rectangle([x, height - pad - 60, x + w, height - pad], fill=ink)
        x += w + rng.choice([2, 3, 4])
    return img


def apply_perspective(img: Image.Image, max_shift: float = 26) -> Image.Image:
    """Mild perspective warp via a quad-to-quad transform."""
    w, h = img.size
    s = max_shift
    src = [(0, 0), (w, 0), (w, h), (0, h)]
    dst = [
        (random.uniform(0, s), random.uniform(0, s)),
        (w - random.uniform(0, s), random.uniform(0, s * 0.5)),
        (w - random.uniform(0, s * 0.5), h - random.uniform(0, s)),
        (random.uniform(0, s * 0.5), h - random.uniform(0, s)),
    ]

    def find_coeffs(pa, pb):
        matrix = []
        for p1, p2 in zip(pa, pb):
            matrix.append([p1[0], p1[1], 1, 0, 0, 0, -p2[0] * p1[0], -p2[0] * p1[1]])
            matrix.append([0, 0, 0, p1[0], p1[1], 1, -p2[1] * p1[0], -p2[1] * p1[1]])
        a = [[0.0] * 8 for _ in range(8)]
        b = [0.0] * 8
        for i in range(8):
            for j in range(8):
                a[i][j] = sum(float(pb[k][0 if k % 2 == 0 else 1] ** (0 if False else 0)) for k in []) or 0
        # solve linear system directly (8x8 gaussian elimination)
        m = []
        for r in range(8):
            row = []
            for c in range(8):
                val = 0.0
                for k in range(4):
                    xa, ya = pa[k]
                    xb, yb = pb[k]
                    if r % 2 == 0:
                        pass
                row.append(0.0)
            m.append(row)
        # simpler: build explicit equations
        eqs = []
        for k in range(4):
            xa, ya = pa[k]
            xb, yb = pb[k]
            # xb = (a*x + b*y + c) / (g*x + h*y + 1)
            # yb = (d*x + e*y + f) / (g*x + h*y + 1)
            eqs.append((xa, ya, xb, yb))
        coeffs = [0.0] * 8
        # gaussian elimination on augmented system
        aug = []
        for xa, ya, xb, yb in eqs:
            aug.append([xb - xa * 0, 0, 0, 0, 0, 0, 0, 0])  # placeholder, replaced below
        # Build properly: unknowns a..h; two equations per point.
        rows = []
        rhs = []
        for xa, ya, xb, yb in eqs:
            rows.append([xa, ya, 1, 0, 0, 0, -xb * xa, -xb * ya]); rhs.append(xb)
            rows.append([0, 0, 0, xa, ya, 1, -yb * xa, -yb * ya]); rhs.append(yb)
        n = 8
        for i in range(n):
            piv = max(range(i, n), key=lambda r: abs(rows[r][i]))
            rows[i], rows[piv] = rows[piv], rows[i]
            rhs[i], rhs[piv] = rhs[piv], rhs[i]
            for r in range(n):
                if r == i:
                    continue
                f = rows[r][i] / rows[i][i]
                for c in range(n):
                    rows[r][c] -= f * rows[i][c]
                rhs[r] -= f * rhs[i]
        coeffs = [rhs[i] / rows[i][i] for i in range(n)]
        return tuple(coeffs)

    out = img.transform((w, h), Image.PERSPECTIVE, find_coeffs(src, dst),
                        resample=Image.BICUBIC)
    return out


def degrade(img: Image.Image) -> Image.Image:
    """Rotation up to 8 degrees, blur and sensor noise."""
    angle = random.uniform(-8, 8)
    img = img.rotate(angle, expand=True, fillcolor=(random.randint(200, 235),) * 3)
    if random.random() < 0.7:
        img = img.filter(ImageFilter.GaussianBlur(radius=random.uniform(0.4, 1.3)))
    enh = random.uniform(0.85, 1.1)
    img = ImageEnhance.Contrast(img).enhance(enh)
    # add grainy noise pixel-wise
    px = img.load()
    w, h = img.size
    step = max(1, min(w, h) // 220)  # sample sparsely for speed
    for y in range(0, h, step):
        for x in range(0, w, step):
            n = random.gauss(0, random.uniform(6, 14))
            r, g, b = px[x, y]
            px[x, y] = (max(0, min(255, int(r + n))),
                        max(0, min(255, int(g + n))),
                        max(0, min(255, int(b + n))))
    return img


def main() -> None:
    out_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else (
        Path.home() / "scratch/maipai-weights/percept-read-text/images")
    out_dir.mkdir(parents=True, exist_ok=True)

    truth = {}
    idx = 0
    langs = ["en", "es", "pt_br"]
    for lang in langs:
        for i, (theme, bg, fg, accent, lines) in enumerate(SCREENS[lang]):
            idx += 1
            name = f"{idx:02d}_{lang}_screen_{theme}.png"
            img = draw_screen(bg, fg, accent, lines)
            img = apply_perspective(img)
            img = degrade(img)
            img.save(out_dir / name)
            truth[name] = {"language": lang, "kind": "screen", "lines": lines}
        for i, (title, lines) in enumerate(LABELS[lang]):
            idx += 1
            name = f"{idx:02d}_{lang}_label.png"
            img = draw_label(title, lines)
            img = apply_perspective(img)
            img = degrade(img)
            img.save(out_dir / name)
            truth[name] = {"language": lang, "kind": "label", "lines": [title] + lines}

    (out_dir / "truth.json").write_text(
        json.dumps(truth, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"wrote {len(truth)} images and truth.json into {out_dir}")


if __name__ == "__main__":
    main()
