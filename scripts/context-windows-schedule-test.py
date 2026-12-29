"""Поведенческий тест сетки окон _h3_static_phased_windows (правка 1196).

Функцию берём из патча студии (оба поколения ядер: comfy-patches и
comfy-patches-0.33), исполняем БЕЗ импорта ComfyUI (функция чистая) и
проверяем инварианты, нарушение которых давало «картинка меняется каждые
17 кадров»:

  • старты окон строго возрастают не менее чем на 5 токенов (нет дублей);
  • разрыв между соседними стартами не больше шага окна (length − overlap),
    т.е. соседние окна перекрываются не меньше нахлёста;
  • все окна целиком внутри клипа, последнее кончается ровно на последнем
    токене (иначе хвост клипа делает одно окно);
  • старты стоят на «родной» сетке H3: кратны 5 латентных токенов
    (5 токенов = 17 кадров), иначе границы попадают внутрь куска модели;
  • для плотной сетки Refine каждый внутренний токен покрыт минимум ДВУМЯ окнами — это и есть
    «нет одиноких зон», из-за которых швы шли чередой ~16–18 кадров;
  • картина границ меняется по номерам шага сэмплирования (фазы различны),
    иначе краевой брак стоит на одном месте всю диффузию (правка 1052).

Выход 0 — всё выполнено.
"""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PATCHES = [
    ROOT / "install" / "comfy-patches" / "comfy_extras" / "nodes_context_windows.py",
    ROOT / "install" / "comfy-patches-0.33" / "comfy_extras" / "nodes_context_windows.py",
]

SRC_RE = re.compile(
    r"^def _h3_static_phased_windows\(.*?(?=^class |\Z)", re.S | re.M)


class Handler:
    def __init__(self, length: int, overlap: int, step: int = 0):
        self.context_length = length
        self.context_overlap = overlap
        self._step = step


def load_fn(path: Path):
    src = path.read_text(encoding="utf-8")
    m = SRC_RE.search(src)
    if not m:
        raise AssertionError(f"{path.name}: не найдена def _h3_static_phased_windows")
    ns: dict = {}
    exec(m.group(0), ns)  # noqa: S102 — исполняем свой код патча
    return ns["_h3_static_phased_windows"]


def latent_t(frames: int) -> int:
    """МиниMax H3: 5 кадров -> 2 токена, дальше +17 кадров = +5 токенов."""
    if frames <= 5:
        return 2
    return ((frames - 5) // 17) * 5 + 2


def check(path: Path, *, dense: bool) -> list[str]:
    fn = load_fn(path)
    bad: list[str] = []
    # (правка 1444) Обычная генерация: h3WindowGeometry(2..8), без плотного
    # нахлёста. У Refine сохраняем отдельное требование двойного покрытия.
    if dense:
        pairs = [(56, 39), (73, 39), (90, 56), (124, 73), (141, 73), (192, 107), (243, 124)]
    else:
        pairs = [(56, 22), (73, 22), (90, 22), (124, 39), (141, 39), (175, 56), (192, 56)]
    for length_f, overlap_f in pairs:
        length = latent_t(length_f)
        overlap = min(latent_t(overlap_f), length - 5)
        stride = length - overlap
        clips = ([77, 125, 294, 510, 701, 1205, 2005, 3005] if dense else
                 [length_f, length_f + 17, 124, 158, 192, 243, 294, 362, 481, 719, 3592])
        for frames_f in clips:
            num = latent_t(frames_f - (frames_f % 17) if dense else frames_f)
            if num <= length:
                if fn(num, Handler(length, overlap), {}) != [list(range(num))]:
                    bad.append(f"{path.name}: короткий клип {num} разбит на окна")
                continue
            phases = set()
            for step in range(12):
                wins = fn(num, Handler(length, overlap, step), {})
                starts = [w[0] for w in wins]
                tag = f"{path.parents[1].name} {length_f}/{overlap_f}к T={num} шаг={step}"
                phases.add(tuple(starts))
                if len(starts) < 2:
                    bad.append(f"{tag}: окно одно при T>length")
                for i, s in enumerate(starts):
                    if s + length > num or s < 0:
                        bad.append(f"{tag}: окно {s}..{s + length - 1} вне [0,{num - 1}]")
                    if i and s - starts[i - 1] < 5:
                        bad.append(f"{tag}: старты {starts[i - 1]}→{s} сблизились")
                    if i and s - starts[i - 1] > stride:
                        bad.append(f"{tag}: разрыв {s - starts[i - 1]} > нахлёста {stride}")
                    if i < len(starts) - 1 and s % 5:
                        bad.append(f"{tag}: старт {s} не на сетке 5 токенов")
                if wins[-1][-1] + 1 != num:
                    bad.append(f"{tag}: последнее окно кончается на {wins[-1][-1]}, нужно {num - 1}")
                cov = [0] * num
                for w in wins:
                    for t in w:
                        cov[t] += 1
                head, tail = wins[0][-1], wins[-1][0]
                inner = cov[head + 1:tail]
                if min(cov) == 0:
                    bad.append(f"{tag}: токен {cov.index(0)} пропущен")
                if dense and inner and min(inner) < 2:
                    bad.append(f"{tag}: токен покрыт {min(inner)} окном (одинокая зона)")
            # фаза обязана двигаться, только если интервалам есть куда
            # расти: при stride = 5 токенов каждый пятый токен и так граница
            # окна, «стоячего» слабого места нет по построению
            if dense and stride > 5 and len(starts) > 2 and len(phases) < 2 and num > 2 * length:
                bad.append(f"{path.name} {length_f}/{overlap_f}к T={num}: "
                           f"границы окон не двигаются по шагам ({len(phases)} фаз)")
    return bad


def report_matrix(cases: list[list[int]]) -> None:
    """Диагностика обычных окон из attention-autotune-test.mjs --matrix."""
    schedules = [load_fn(p) for p in PATCHES]
    ratios = []
    fixed = single = 0
    for frames, length, overlap in cases:
        t, size, cross = map(latent_t, (frames, length, overlap))
        phases = set()
        has_single = False
        for step in range(12):
            wins, legacy = [fn(t, Handler(size, cross, step), {}) for fn in schedules]
            if wins != legacy:
                raise AssertionError(f"Разные сетки ядер: {frames}/{length}/{overlap}")
            phases.add(tuple(w[0] for w in wins))
            coverage = [0] * t
            for window in wins:
                for i in window:
                    coverage[i] += 1
            if min(coverage) == 0:
                raise AssertionError(f"Пропуск: {frames}/{length}/{overlap}")
            has_single |= 1 in coverage[size:t - size]
            ratios.append(len(wins) * size / t)
        fixed += len(phases) == 1
        single += has_single
    print(json.dumps(dict(grids=len(cases), fixed=fixed, single=single,
                          min_ratio=round(min(ratios, default=1), 2),
                          max_ratio=round(max(ratios, default=1), 2))))


def main() -> int:
    if '--matrix' in sys.argv:
        report_matrix(json.load(sys.stdin))
        return 0
    problems: list[str] = []
    for p in PATCHES:
        if not p.exists():
            problems.append(f"нет файла {p}")
            continue
        problems += check(p, dense=True)
        problems += check(p, dense=False)
    if problems:
        print("ПРОВАЛ сетки окон:")
        for x in problems[:40]:
            print("  -", x)
        print(f"всего нарушений: {len(problems)}")
        return 1
    print("сетка окон: Генерация и Refine, оба ядра — инварианты выполнены")
    return 0


if __name__ == "__main__":
    sys.exit(main())
